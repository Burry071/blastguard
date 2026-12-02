// Shared by backend/test/fixtures/{ast,cost}/generate.mjs.
//
// Each scenario is one pull request against a repository tree. The generator commits the tree to a
// throwaway git repository, applies the scenario's edits, and records `git diff -M --unified=99999`, so
// every fixture is genuine git output. A full-context diff holds the base and head text of every changed
// file, which is all the tests need besides the unchanged files in the tree.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Replace exactly one occurrence of `from` with `to` in `file`. */
export const replace = (file, from, to) => ({ op: "replace", file, from, to });
export const remove = (file) => ({ op: "delete", file });
export const move = (from, to) => ({ op: "move", from, to });
export const write = (file, text) => ({ op: "write", file, text });

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.quotepath=off", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function applyOps(repo, ops, name) {
  const path = (p) => join(repo, ...p.split("/"));
  for (const o of ops) {
    if (o.op === "replace") {
      const text = readFileSync(path(o.file), "utf8");
      const first = text.indexOf(o.from);
      if (first === -1 || text.indexOf(o.from, first + 1) !== -1) {
        throw new Error(`${name}: expected exactly one match for ${JSON.stringify(o.from)} in ${o.file}`);
      }
      writeFileSync(path(o.file), text.slice(0, first) + o.to + text.slice(first + o.from.length));
    } else if (o.op === "delete") {
      rmSync(path(o.file));
    } else if (o.op === "move") {
      mkdirSync(dirname(path(o.to)), { recursive: true });
      git(repo, "mv", o.from, o.to);
    } else if (o.op === "write") {
      mkdirSync(dirname(path(o.file)), { recursive: true });
      writeFileSync(path(o.file), o.text);
    }
  }
}

/** Writes `<out>/<name>.diff` for every scenario and removes stale `.diff` files that no scenario owns. */
export function generate({ tree, out, scenarios }) {
  const work = mkdtempSync(join(tmpdir(), "blastguard-fixtures-"));
  try {
    cpSync(tree, work, { recursive: true });
    git(work, "init", "-q", "-b", "main");
    git(work, "config", "user.email", "fixtures@blastguard.invalid");
    git(work, "config", "user.name", "fixtures");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "base");

    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    for (const [name, ops] of Object.entries(scenarios)) {
      applyOps(work, ops, name);
      git(work, "add", "-A");
      const diff = git(work, "diff", "--cached", "-M", "--unified=99999", "--no-color");
      if (diff.trim() === "") throw new Error(`${name}: produced an empty diff`);
      writeFileSync(join(out, `${name}.diff`), diff);
      git(work, "reset", "-q", "--hard", "HEAD");
      git(work, "clean", "-fdq");
      console.log(`${name.padEnd(30)} ${diff.split("\n").length} lines`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
