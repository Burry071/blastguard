/**
 * Unified diff to the head-side lines a pull request touched (Task 6.1, pulled forward because the
 * engine tests run on real unified diffs). Pure.
 *
 * Accepts GitHub's `patch` field (hunks only) and a full `git diff` of one file (headers before the
 * first hunk are ignored). Hunk line counts decide where a hunk ends, so a deleted line that starts
 * with `-- ` is never mistaken for a file header.
 */
import { ALL_LINES, NO_LINES, changedLines, type ChangedLines } from "../changed-lines.js";

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * The changed lines of one file from the "list pull request files" response.
 *
 * GitHub omits `patch` in two different situations, and `changes` (additions + deletions, which GitHub
 * still reports) tells them apart:
 * - `changes === 0`: nothing in the content changed. This is a pure rename (100% similarity), a
 *   mode-only change, or an empty or binary file. No line counts as changed, so `NO_LINES`.
 *   Treating it as `ALL_LINES` would blame a renamed file for every old risk inside it.
 * - `changes > 0`: the diff is too large for GitHub to include. Any line may have changed, so `ALL_LINES`.
 */
export function changedLinesFor(file: { readonly patch?: string | undefined; readonly changes: number }): ChangedLines {
  if (file.patch !== undefined) return parsePatch(file.patch);
  return file.changes === 0 ? NO_LINES : ALL_LINES;
}

/**
 * `undefined` means GitHub omitted the patch, so every line counts as changed (callers that know the
 * file's `changes` count should use `changedLinesFor`). An empty string means a diff with no content
 * change, so no line does.
 */
export function parsePatch(patch: string | undefined): ChangedLines {
  if (patch === undefined) return ALL_LINES;

  const added = new Set<number>();
  const deletedAfter = new Set<number>();
  let oldRemaining = 0;
  let newRemaining = 0;
  let headLine = 0;

  for (const line of patch.split("\n")) {
    if (oldRemaining <= 0 && newRemaining <= 0) {
      const header = HUNK_HEADER.exec(line);
      if (header === null) continue;
      oldRemaining = header[1] === undefined ? 1 : Number(header[1]);
      headLine = Number(header[2]);
      newRemaining = header[3] === undefined ? 1 : Number(header[3]);
      continue;
    }

    const marker = line[0];
    if (marker === "\\") continue; // "\ No newline at end of file"
    if (marker === "+") {
      added.add(headLine);
      headLine += 1;
      newRemaining -= 1;
    } else if (marker === "-") {
      deletedAfter.add(headLine - 1);
      oldRemaining -= 1;
    } else {
      // Context line. An empty line is context whose trailing space a tool stripped.
      headLine += 1;
      oldRemaining -= 1;
      newRemaining -= 1;
    }
  }

  return changedLines(added, deletedAfter);
}
