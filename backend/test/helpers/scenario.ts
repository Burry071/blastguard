/**
 * Loads a pull request fixture: a base repository tree on disk plus the full-context `git diff` of
 * the PR. From them it rebuilds what the engines receive: the head snapshot and the changed files with
 * their changed lines (read from the real unified diff by `parsePatch`).
 *
 * Every changed file's base text is reconstructed from the diff and compared with the tree on disk, so
 * a stale fixture fails loudly instead of testing the wrong thing.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { NO_LINES } from "../../src/changed-lines.js";
import type { FileStatus } from "../../src/contracts.js";
import { parsePatch } from "../../src/github/patch.js";
import type { ChangedFile, SourceFile } from "../../src/snapshot.js";

const fixturesRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

export interface Scenario {
  /** Every file of the head commit, in directory order. */
  readonly headFiles: SourceFile[];
  readonly changes: ChangedFile[];
  /** Head text by path, for assertions that quote source lines. */
  readonly headText: ReadonlyMap<string, string>;
  /** The repository tree before the PR, by path. */
  readonly baseText: ReadonlyMap<string, string>;
}

export interface DiffSection {
  readonly path: string;
  readonly previousPath?: string;
  readonly status: FileStatus;
  /** Hunks only, the shape of GitHub's `patch` field. `undefined` when the diff has no hunk (pure rename). */
  readonly patch?: string;
  readonly baseText?: string;
  readonly headText?: string;
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]))
    .sort();
}

function readTree(treeDir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const absolute of walk(treeDir)) {
    files.set(relative(treeDir, absolute).split("\\").join("/"), readFileSync(absolute, "utf8"));
  }
  return files;
}

/** Splits `git diff` output into one section per file and rebuilds base and head text from the hunk. */
export function parseGitDiff(diff: string): DiffSection[] {
  const sections: DiffSection[] = [];
  const blocks = diff.split(/^diff --git /m).slice(1);

  for (const block of blocks) {
    const lines = block.split("\n");
    const firstHunk = lines.findIndex((line) => line.startsWith("@@ "));
    const header = firstHunk === -1 ? lines : lines.slice(0, firstHunk);
    const hunkLines = firstHunk === -1 ? [] : lines.slice(firstHunk);

    const pick = (prefix: string): string | undefined =>
      header.find((line) => line.startsWith(prefix))?.slice(prefix.length);
    const renameFrom = pick("rename from ");
    const renameTo = pick("rename to ");
    const isNew = header.some((line) => line.startsWith("new file mode"));
    const isDeleted = header.some((line) => line.startsWith("deleted file mode"));
    const aPath = /^a\/(.+?) b\//.exec(lines[0] ?? "")?.[1];
    const path = renameTo ?? (isDeleted ? aPath : pick("+++ b/") ?? aPath);
    if (path === undefined) throw new Error(`Cannot read the file path from diff header: ${lines[0]}`);

    const status: FileStatus = renameTo !== undefined ? "renamed" : isNew ? "added" : isDeleted ? "removed" : "modified";
    const base: string[] = [];
    const head: string[] = [];
    let hunks = 0;
    for (const line of hunkLines) {
      if (line.startsWith("@@ ")) {
        hunks += 1;
        if (hunks > 1) throw new Error(`${path}: fixtures must be full-context diffs with a single hunk`);
      } else if (line.startsWith("\\")) {
        throw new Error(`${path}: "No newline at end of file" is not supported by the fixture loader`);
      } else if (line.startsWith("+")) head.push(line.slice(1));
      else if (line.startsWith("-")) base.push(line.slice(1));
      else if (line.startsWith(" ")) {
        base.push(line.slice(1));
        head.push(line.slice(1));
      }
    }

    // Trailing "" entries come from the diff's final newline; every fixture file ends with one.
    const text = (rows: string[]): string => `${rows.join("\n")}\n`;
    sections.push({
      path,
      ...(renameFrom === undefined ? {} : { previousPath: renameFrom }),
      status,
      ...(firstHunk === -1 ? {} : { patch: hunkLines.join("\n") }),
      ...(status === "added" ? {} : { baseText: firstHunk === -1 ? undefined : text(base) }),
      ...(status === "removed" ? {} : { headText: firstHunk === -1 ? undefined : text(head) }),
    } as DiffSection);
  }
  return sections;
}

/** Fixture directory `<suite>/<repo>` holds `tree/` and `scenarios/<name>.diff`. */
export function loadScenario(suite: string, repo: string, name: string): Scenario {
  const repoDir = join(fixturesRoot, suite, repo);
  const tree = readTree(join(repoDir, "tree"));
  const sections = parseGitDiff(readFileSync(join(repoDir, "scenarios", `${name}.diff`), "utf8"));

  const head = new Map(tree);
  const changes: ChangedFile[] = [];

  for (const section of sections) {
    const originPath = section.previousPath ?? section.path;
    if (section.status !== "added") {
      const onDisk = tree.get(originPath);
      if (onDisk === undefined) throw new Error(`${name}: ${originPath} is not in the base tree`);
      if (section.baseText !== undefined && section.baseText !== onDisk) {
        throw new Error(`${name}: the diff's base text for ${originPath} no longer matches the tree. Rerun generate.mjs.`);
      }
    }

    if (section.status === "removed") {
      head.delete(section.path);
    } else {
      if (section.previousPath !== undefined) head.delete(section.previousPath);
      head.set(section.path, section.headText ?? tree.get(originPath) ?? "");
    }

    changes.push({
      path: section.path,
      ...(section.previousPath === undefined ? {} : { previousPath: section.previousPath }),
      status: section.status,
      // A pure rename has no hunk, and GitHub omits its patch: nothing in the file changed.
      changed: section.patch === undefined ? NO_LINES : parsePatch(section.patch),
    });
  }

  return {
    headFiles: [...head].map(([path, text]) => ({ path, text })),
    changes,
    headText: head,
    baseText: tree,
  };
}
