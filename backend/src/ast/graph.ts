/**
 * Forward and reverse import edges over the head file set, and the blast radius: a breadth-first walk
 * over reverse edges from the changed files, up to depth 3. Pure and independent of input order.
 */
import { compareNumbers, compareStrings } from "../compare.js";
import { LIMITS } from "../limits.js";
import type { BlastRadius, FileStatus } from "../contracts.js";
import { indexImports } from "./parse.js";
import { resolveRelative } from "./resolve.js";

export interface ResolvedEdge {
  /** The imported module, resolved to a head file or to a path the PR removed. */
  readonly target: string;
  readonly targetKind: "head" | "deleted";
  readonly specifier: string;
  /** Line of the specifier string in the importer. */
  readonly line: number;
}

export interface ImportGraph {
  /** Resolved edges per importer, in source order. */
  readonly forward: ReadonlyMap<string, readonly ResolvedEdge[]>;
  /** Importers per target, sorted by path and unique. */
  readonly reverse: ReadonlyMap<string, readonly string[]>;
}

/**
 * `headTexts` maps every head TypeScript source to its text. An import resolves against the head files
 * first, so a module the PR replaced with another file at a different probe position still counts as
 * present. Only when nothing in head matches is `deletedPaths` consulted.
 */
export function buildGraph(headTexts: ReadonlyMap<string, string>, deletedPaths: ReadonlySet<string>): ImportGraph {
  const inHead = (path: string): boolean => headTexts.has(path);
  const inDeleted = (path: string): boolean => deletedPaths.has(path);

  const forward = new Map<string, ResolvedEdge[]>();
  const reverseSets = new Map<string, Set<string>>();

  for (const [path, text] of headTexts) {
    const edges: ResolvedEdge[] = [];
    for (const ref of indexImports(text)) {
      const head = resolveRelative(path, ref.specifier, inHead);
      const deleted = head === undefined ? resolveRelative(path, ref.specifier, inDeleted) : undefined;
      const target = head ?? deleted;
      if (target === undefined) continue;
      edges.push({ target, targetKind: head === undefined ? "deleted" : "head", specifier: ref.specifier, line: ref.line });
      let importers = reverseSets.get(target);
      if (importers === undefined) reverseSets.set(target, (importers = new Set()));
      importers.add(path);
    }
    forward.set(path, edges);
  }

  const reverse = new Map<string, string[]>();
  for (const [target, importers] of reverseSets) reverse.set(target, [...importers].sort(compareStrings));
  return { forward, reverse };
}

export interface ImpactedFile {
  readonly file: string;
  readonly depth: number;
  /** The file one hop closer to a changed file: the smallest path among its imports at depth - 1. */
  readonly via: string;
  /** The line in `file` that first imports `via`. */
  readonly line: number;
}

/**
 * Every file within `LIMITS.maxBlastRadiusDepth` reverse-import hops of a changed file, excluding the
 * changed files themselves. `depth` is the shortest such distance. Sorted by depth, then path.
 */
export function blastRadius(graph: ImportGraph, changed: ReadonlySet<string>): ImpactedFile[] {
  const depthOf = new Map<string, number>();
  for (const path of changed) depthOf.set(path, 0);

  let frontier = [...changed].sort(compareStrings);
  for (let depth = 1; depth <= LIMITS.maxBlastRadiusDepth && frontier.length > 0; depth++) {
    const next = new Set<string>();
    for (const path of frontier) {
      for (const importer of graph.reverse.get(path) ?? []) {
        if (!depthOf.has(importer)) {
          depthOf.set(importer, depth);
          next.add(importer);
        }
      }
    }
    frontier = [...next].sort(compareStrings);
  }

  const impacted: ImpactedFile[] = [];
  for (const [file, depth] of depthOf) {
    if (depth === 0) continue;
    let via: string | undefined;
    let line = 0;
    // Edges are in source order, so the first edge to the chosen target is its first import line.
    for (const edge of graph.forward.get(file) ?? []) {
      if (depthOf.get(edge.target) === depth - 1 && (via === undefined || compareStrings(edge.target, via) < 0)) {
        via = edge.target;
        line = edge.line;
      }
    }
    // Every impacted file was reached through a reverse edge, so `via` always exists.
    if (via !== undefined) impacted.push({ file, depth, via, line });
  }
  return impacted.sort((a, b) => compareNumbers(a.depth, b.depth) || compareStrings(a.file, b.file));
}

/** The contract shape: the changed and impacted files listed up to their caps, each with its true total. */
export function toBlastRadius(
  changedFiles: readonly { path: string; status: FileStatus }[],
  impacted: readonly ImpactedFile[],
): BlastRadius {
  const sorted = [...changedFiles].sort((a, b) => compareStrings(a.path, b.path));
  return {
    changedFiles: sorted.slice(0, LIMITS.maxChangedFilesListed),
    totalChangedFiles: sorted.length,
    impacted: impacted.slice(0, LIMITS.maxImpactedFilesListed).map(({ file, depth, via, line }) => ({ file, depth, via, line })),
    totalImpacted: impacted.length,
  };
}
