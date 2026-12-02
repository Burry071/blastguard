/** Input shapes shared by the AST and cost engines. Plain data: the engines never touch I/O. */
import type { ChangedLines } from "./changed-lines.js";
import type { FileStatus } from "./contracts.js";

/** One file of the head commit: a repository-relative POSIX path and its text. */
export interface SourceFile {
  readonly path: string;
  readonly text: string;
}

/** One file of the PR, as GitHub lists it. */
export interface ChangedFile {
  /** Path at head (the new path for a rename). */
  readonly path: string;
  /** Old path of a renamed file. */
  readonly previousPath?: string;
  readonly status: FileStatus;
  /**
   * The head-side lines the PR touched. Build it with `parsePatch(file.patch)`; a renamed file whose
   * content did not change has `NO_LINES`, because GitHub omits its patch.
   */
  readonly changed: ChangedLines;
}
