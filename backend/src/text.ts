/**
 * Line helpers shared by the AST and cost engines.
 *
 * Lines are separated by `\n` only (a `\r\n` pair ends in `\n`), the same rule git uses to number
 * the lines of a diff. TypeScript's own line map also splits on a lone `\r`, U+2028, and U+2029, so
 * it must not be used to report a line number that is compared with a PR's changed lines.
 */

/** Offsets at which each 1-based line starts: `starts[0]` is line 1. */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

/** 1-based line containing the character offset `pos`. */
export function lineNumberAt(starts: readonly number[], pos: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((starts[mid] ?? 0) <= pos) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

/** Text of a 1-based line without its line terminator, or `undefined` when the line does not exist. */
export function lineText(text: string, starts: readonly number[], line: number): string | undefined {
  const start = starts[line - 1];
  if (start === undefined) return undefined;
  const end = starts[line] ?? text.length;
  return text.slice(start, end).replace(/\r?\n$/, "");
}

export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 3)}...`;
}

export const EVIDENCE_MAX_LENGTH = 300;

/** One flagged source line, trimmed and cut to the 300-character evidence limit. `undefined` when blank. */
export function evidenceFor(text: string, starts: readonly number[], line: number): string | undefined {
  const raw = lineText(text, starts, line)?.trim();
  return raw === undefined || raw === "" ? undefined : raw.slice(0, EVIDENCE_MAX_LENGTH);
}
