/**
 * The four AST rules. Each one fires only on what the syntax proves, and each emits a candidate with
 * a rule fix and one line of evidence. Severity is fixed by the rule, never by a model.
 */
import { compareStrings } from "../compare.js";
import { isRangeChanged, type ChangedLines } from "../changed-lines.js";
import type { CandidateFinding } from "../contracts.js";
import { findingId } from "../pipeline/verdict.js";
import { evidenceFor, lineStarts, truncate } from "../text.js";
import type { ImportGraph } from "./graph.js";
import type { ExportInfo, ImportBinding, ImportRecord, ParsedModule } from "./parse.js";

export const AST_RULES = {
  deletedModule: "AST_IMPORT_OF_DELETED_MODULE",
  missingExport: "AST_MISSING_EXPORT",
  arityMismatch: "AST_CALL_ARITY_MISMATCH",
  wideBlastRadius: "AST_WIDE_BLAST_RADIUS",
} as const;

/** Direct importers of one changed export: HIGH from this many, MEDIUM from `MEDIUM_IMPORTERS`. */
export const HIGH_IMPORTERS = 10;
export const MEDIUM_IMPORTERS = 3;
const LISTED_IMPORTERS = 5;

export interface RuleContext {
  readonly headTexts: ReadonlyMap<string, string>;
  readonly graph: ImportGraph;
  /** Changed TypeScript files that exist at head, with the lines the PR touched, sorted by path. */
  readonly changedModules: ReadonlyMap<string, ChangedLines>;
  /** TypeScript files the PR removed or renamed away, mapped to their new path when renamed. */
  readonly deleted: ReadonlyMap<string, string | undefined>;
  readonly parse: (path: string) => ParsedModule;
  /** Resolves a specifier against head files. */
  readonly resolveHead: (from: string, specifier: string) => string | undefined;
}

function textOf(context: RuleContext, path: string): string {
  return context.headTexts.get(path) ?? "";
}

function evidence(context: RuleContext, path: string, line: number): string | undefined {
  const text = textOf(context, path);
  return evidenceFor(text, lineStarts(text), line);
}

function candidate(
  fields: Omit<CandidateFinding, "id" | "category" | "fix" | "title"> & {
    title: string;
    discriminator: string;
    fix: string;
  },
): CandidateFinding {
  const { discriminator, fix, title, ...rest } = fields;
  return {
    ...rest,
    id: findingId({ ruleId: rest.ruleId, file: rest.file, line: rest.line, discriminator }),
    category: "blast-radius",
    title: truncate(title, 200),
    fix: { instruction: truncate(fix, 500), source: "rule" },
  };
}

/** AST_IMPORT_OF_DELETED_MODULE: a head file imports a module the PR deletes or renames away. */
export function importOfDeletedModule(context: RuleContext): CandidateFinding[] {
  const found: CandidateFinding[] = [];
  for (const [importer, edges] of context.graph.forward) {
    for (const edge of edges) {
      if (edge.targetKind !== "deleted") continue;
      const renamedTo = context.deleted.get(edge.target);
      const fix =
        renamedTo === undefined
          ? `Restore ${edge.target}, which this PR deletes, or remove the import of "${edge.specifier}".`
          : `Point the import of "${edge.specifier}" at ${renamedTo}, where this PR moved the module, or restore ${edge.target}.`;
      found.push(
        candidate({
          ruleId: AST_RULES.deletedModule,
          severity: "CRITICAL",
          title: `Import of deleted module "${edge.specifier}"`,
          file: importer,
          line: edge.line,
          ...optional(evidence(context, importer, edge.line)),
          discriminator: edge.specifier,
          fix,
        }),
      );
    }
  }
  return found;
}

function optional(evidenceText: string | undefined): { evidence?: string } {
  return evidenceText === undefined ? {} : { evidence: evidenceText };
}

/** Import records of `importer` whose specifier resolves to `target`, in source order. */
function recordsPointingAt(context: RuleContext, importer: string, target: string): ImportRecord[] {
  return context
    .parse(importer)
    .imports.filter((record) => record.form !== "require" && context.resolveHead(importer, record.specifier) === target);
}

function usableImporters(context: RuleContext, target: string): { path: string; parsed: ParsedModule }[] {
  const importers: { path: string; parsed: ParsedModule }[] = [];
  for (const path of context.graph.reverse.get(target) ?? []) {
    if (path === target) continue;
    const parsed = context.parse(path);
    if (!parsed.hasSyntaxErrors) importers.push({ path, parsed });
  }
  return importers;
}

/** AST_MISSING_EXPORT: a head file imports a name a changed module does not export. */
export function missingExport(context: RuleContext): CandidateFinding[] {
  const found: CandidateFinding[] = [];
  for (const target of context.changedModules.keys()) {
    const module = context.parse(target);
    if (module.openExports || module.hasSyntaxErrors) continue; // export * / export =: absence is unprovable
    const available = [...module.exports.keys()].sort(compareStrings);
    for (const { path: importer } of usableImporters(context, target)) {
      for (const record of recordsPointingAt(context, importer, target)) {
        for (const binding of record.bindings) {
          if (binding.kind === "namespace" || module.exports.has(binding.imported)) continue;
          const name = binding.kind === "default" ? "default export" : `"${binding.imported}"`;
          const names = available.length === 0 ? "none" : available.slice(0, 8).join(", ");
          found.push(
            candidate({
              ruleId: AST_RULES.missingExport,
              severity: "CRITICAL",
              title: `${target} does not export ${name}`,
              file: importer,
              line: binding.line,
              ...optional(evidence(context, importer, binding.line)),
              discriminator: `${target}|${binding.imported}`,
              fix: `Restore or re-export ${name} in ${target}, or update the import. ${target} exports: ${names}.`,
            }),
          );
        }
      }
    }
  }
  return found;
}

function describeArity(min: number, max: number): string {
  if (max === Number.POSITIVE_INFINITY) return `at least ${min}`;
  return min === max ? `${min}` : `${min} to ${max}`;
}

/** AST_CALL_ARITY_MISMATCH: a call passes a count of arguments the changed function no longer accepts. */
export function callArityMismatch(context: RuleContext): CandidateFinding[] {
  const found: CandidateFinding[] = [];
  for (const [target, changed] of context.changedModules) {
    const module = context.parse(target);
    if (module.hasSyntaxErrors) continue;
    const functions = new Map<string, ExportInfo>();
    for (const info of module.exports.values()) {
      const signature = info.signature;
      if (signature !== undefined && isRangeChanged(changed, signature.startLine, signature.endLine)) {
        functions.set(info.name, info);
      }
    }
    if (functions.size === 0) continue;

    for (const { path: importer, parsed } of usableImporters(context, target)) {
      for (const record of recordsPointingAt(context, importer, target)) {
        if (record.form !== "import") continue;
        for (const binding of record.bindings) {
          if (parsed.shadowed.has(binding.local)) continue;
          for (const call of parsed.calls) {
            const info = calledExport(binding, call.callee, functions);
            const signature = info?.signature;
            if (info === undefined || signature === undefined || call.hasSpread) continue;
            if (call.argCount >= signature.min && call.argCount <= signature.max) continue;
            found.push(
              candidate({
                ruleId: AST_RULES.arityMismatch,
                severity: "CRITICAL",
                title: `Call to ${call.callee} passes ${call.argCount} arguments`,
                file: importer,
                line: call.line,
                ...optional(evidence(context, importer, call.line)),
                discriminator: `${target}|${info.name}|${call.argCount}`,
                fix:
                  `${info.name === "default" ? "The default export" : info.name} in ${target} now accepts ` +
                  `${describeArity(signature.min, signature.max)} arguments, but this call passes ${call.argCount}. ` +
                  "Pass the arguments the new signature requires.",
              }),
            );
          }
        }
      }
    }
  }
  return found;
}

/** The changed function a call refers to through this import binding, if any. */
function calledExport(
  binding: ImportBinding,
  callee: string,
  functions: ReadonlyMap<string, ExportInfo>,
): ExportInfo | undefined {
  if (binding.kind === "namespace") {
    return callee.startsWith(`${binding.local}.`) ? functions.get(callee.slice(binding.local.length + 1)) : undefined;
  }
  return callee === binding.local ? functions.get(binding.imported) : undefined;
}

/** AST_WIDE_BLAST_RADIUS: a changed exported declaration has many direct importers. */
export function wideBlastRadius(context: RuleContext): CandidateFinding[] {
  const found: CandidateFinding[] = [];
  for (const [target, changed] of context.changedModules) {
    const module = context.parse(target);
    if (module.hasSyntaxErrors) continue;

    const importersByName = new Map<string, Set<string>>();
    for (const { path: importer } of usableImporters(context, target)) {
      for (const record of recordsPointingAt(context, importer, target)) {
        for (const binding of record.bindings) {
          if (binding.kind === "namespace") continue;
          let importers = importersByName.get(binding.imported);
          if (importers === undefined) importersByName.set(binding.imported, (importers = new Set()));
          importers.add(importer);
        }
      }
    }

    for (const info of module.exports.values()) {
      if (!isRangeChanged(changed, info.startLine, info.endLine)) continue;
      const importers = [...(importersByName.get(info.name) ?? [])].sort(compareStrings);
      if (importers.length < MEDIUM_IMPORTERS) continue;

      const listed = importers.slice(0, LISTED_IMPORTERS).join(", ");
      const more = importers.length > LISTED_IMPORTERS ? `, and ${importers.length - LISTED_IMPORTERS} more` : "";
      const name = info.name === "default" ? "the default export" : info.name;
      found.push(
        candidate({
          ruleId: AST_RULES.wideBlastRadius,
          severity: importers.length >= HIGH_IMPORTERS ? "HIGH" : "MEDIUM",
          title: `${name} in ${target} is imported by ${importers.length} files`,
          file: target,
          line: info.startLine,
          ...optional(evidence(context, target, info.startLine)),
          discriminator: info.name,
          fix: `Review and test the ${importers.length} direct importers of ${name} before merging: ${listed}${more}.`,
        }),
      );
    }
  }
  return found;
}
