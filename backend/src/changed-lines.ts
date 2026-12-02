/**
 * The head-side lines a pull request touched in one file. Shared by the AST and cost engines.
 *
 * A unified diff lists added lines, but a pure deletion has no head-side line. Both are tracked:
 * - `added`: head-side line numbers the PR added or modified.
 * - `deletedAfter`: head-side line numbers `p` such that the PR deleted lines between head line `p`
 *   and head line `p + 1` (`0` means before the first line).
 *
 * A line range counts as changed when it holds an added line, or when a deletion happened between
 * two of its lines. A deletion between two declarations therefore changes neither declaration.
 */
export type ChangedLines =
  | { readonly kind: "all" }
  | {
      readonly kind: "lines";
      readonly added: ReadonlySet<number>;
      readonly deletedAfter: ReadonlySet<number>;
    };

/** Every line counts as changed: new files, and files whose diff GitHub omitted. */
export const ALL_LINES: ChangedLines = { kind: "all" };

/** Nothing counts as changed. */
export const NO_LINES: ChangedLines = { kind: "lines", added: new Set(), deletedAfter: new Set() };

export function changedLines(added: Iterable<number>, deletedAfter: Iterable<number> = []): ChangedLines {
  return { kind: "lines", added: new Set(added), deletedAfter: new Set(deletedAfter) };
}

export function isLineChanged(changed: ChangedLines, line: number): boolean {
  return changed.kind === "all" || changed.added.has(line);
}

/** Whether the inclusive 1-based range `[start, end]` was touched by the PR. */
export function isRangeChanged(changed: ChangedLines, start: number, end: number): boolean {
  return firstChangedLineIn(changed, start, end) !== undefined;
}

/**
 * The first line inside `[start, end]` that the PR touched, or `undefined`. For a deletion the line
 * is the first head line after the deleted text.
 */
export function firstChangedLineIn(changed: ChangedLines, start: number, end: number): number | undefined {
  if (end < start) return undefined;
  if (changed.kind === "all") return start;
  let first: number | undefined;
  for (const line of changed.added) {
    if (line >= start && line <= end && (first === undefined || line < first)) first = line;
  }
  for (const point of changed.deletedAfter) {
    const line = point + 1;
    if (point >= start && point < end && (first === undefined || line < first)) first = line;
  }
  return first;
}
