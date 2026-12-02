/**
 * Deterministic AST analysis: the reverse import graph, the blast radius, and breaking-change
 * candidates. Pure: no I/O, clock, or randomness. The same files and changes produce the same output
 * in the same order, whatever order the files arrive in.
 */
import { ALL_LINES, type ChangedLines } from "../changed-lines.js";
import { compareStrings, uniqueSortedFindings } from "../compare.js";
import type { BlastRadius, CandidateFinding, FileStatus } from "../contracts.js";
import type { ChangedFile, SourceFile } from "../snapshot.js";
import { blastRadius, buildGraph, toBlastRadius } from "./graph.js";
import { parseModule, type ParsedModule } from "./parse.js";
import { isTypeScriptSource, resolveRelative } from "./resolve.js";
import { callArityMismatch, importOfDeletedModule, missingExport, wideBlastRadius, type RuleContext } from "./rules.js";

export interface AnalyzeAstInput {
  /** Every TypeScript source at the PR head commit. Other files are ignored. Paths must be unique. */
  readonly files: readonly SourceFile[];
  /** Every file the PR changed. Non-TypeScript files are ignored. */
  readonly changes: readonly ChangedFile[];
}

export interface AstAnalysis {
  readonly blastRadius: BlastRadius;
  /** Candidates before the confidence gate, deduplicated and sorted. */
  readonly candidates: CandidateFinding[];
}

export function analyzeAst({ files, changes }: AnalyzeAstInput): AstAnalysis {
  // Sorting first makes every later step independent of the order the caller supplied.
  const headTexts = new Map<string, string>();
  for (const file of [...files].sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.text, b.text))) {
    if (isTypeScriptSource(file.path) && !headTexts.has(file.path)) headTexts.set(file.path, file.text);
  }

  const changedModules = new Map<string, ChangedLines>();
  const deleted = new Map<string, string | undefined>();
  const changedFiles = new Map<string, FileStatus>();

  for (const change of [...changes].sort((a, b) => compareStrings(a.path, b.path))) {
    const currentIsTs = isTypeScriptSource(change.path);
    const previous = change.previousPath;
    const previousIsTs = previous !== undefined && isTypeScriptSource(previous);

    if (change.status === "removed") {
      if (currentIsTs) {
        deleted.set(change.path, undefined);
        changedFiles.set(change.path, "removed");
      }
    } else if (currentIsTs) {
      if (change.status !== "unchanged") {
        changedFiles.set(change.path, change.status);
        changedModules.set(change.path, change.status === "added" ? ALL_LINES : change.changed);
      }
      if (change.status === "renamed" && previousIsTs) deleted.set(previous, change.path);
    } else if (change.status === "renamed" && previousIsTs) {
      // A TypeScript file renamed to a non-TypeScript path is gone as far as importers can tell.
      deleted.set(previous, undefined);
      changedFiles.set(previous, "removed");
    }
  }
  // A path that exists at head is not deleted, whatever else the PR did to it.
  for (const path of deleted.keys()) if (headTexts.has(path)) deleted.delete(path);
  const headChanged = new Map([...changedModules].filter(([path]) => headTexts.has(path)));

  const graph = buildGraph(headTexts, new Set(deleted.keys()));

  const parsedCache = new Map<string, ParsedModule>();
  const parse = (path: string): ParsedModule => {
    let parsed = parsedCache.get(path);
    if (parsed === undefined) parsedCache.set(path, (parsed = parseModule(path, headTexts.get(path) ?? "")));
    return parsed;
  };
  const inHead = (path: string): boolean => headTexts.has(path);

  const context: RuleContext = {
    headTexts,
    graph,
    changedModules: headChanged,
    deleted,
    parse,
    resolveHead: (from, specifier) => resolveRelative(from, specifier, inHead),
  };

  const changedSet = new Set<string>([...changedModules.keys(), ...deleted.keys()]);
  const impacted = blastRadius(graph, changedSet);

  const candidates = uniqueSortedFindings([
    ...importOfDeletedModule(context),
    ...missingExport(context),
    ...callArityMismatch(context),
    ...wideBlastRadius(context),
  ]);

  return {
    blastRadius: toBlastRadius(
      [...changedFiles].map(([path, status]) => ({ path, status })),
      impacted,
    ),
    candidates,
  };
}
