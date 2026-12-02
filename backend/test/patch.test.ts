import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isLineChanged, isRangeChanged, firstChangedLineIn } from "../src/changed-lines.js";
import { parsePatch } from "../src/github/patch.js";
import { parseGitDiff } from "./helpers/scenario.js";

/** The shape of GitHub's `patch` field: hunks only, with the usual 3 lines of context. */
const GITHUB_PATCH = [
  "@@ -1,6 +1,7 @@",
  " import a from './a';",
  "-import b from './b';",
  "+import b from './b.js';",
  "+import c from './c';",
  " ",
  " export function f() {",
  "   return 1;",
  " }",
  "@@ -20,5 +21,4 @@ export function g() {",
  "   const x = 1;",
  "-  const y = 2;",
  "-  const z = 3;",
  "+  const yz = 5;",
  "   return x;",
  " }",
].join("\n");

describe("parsePatch", () => {
  it("reads added and modified head lines from a GitHub patch, across hunks", () => {
    const result = parsePatch(GITHUB_PATCH);
    expect(result.kind).toBe("lines");
    if (result.kind !== "lines") return;
    expect([...result.added].sort((a, b) => a - b)).toEqual([2, 3, 22]);
    // Lines deleted after head line 1 (old `import b`) and after head line 21 (old `const y`, `const z`).
    expect([...result.deletedAfter].sort((a, b) => a - b)).toEqual([1, 21]);
  });

  it("treats a missing patch as the whole file and an empty patch as no change", () => {
    expect(parsePatch(undefined)).toEqual({ kind: "all" });
    const none = parsePatch("");
    expect(isRangeChanged(none, 1, 1000)).toBe(false);
  });

  it("does not mistake a deleted line that starts with `-- ` or an added line that starts with `++` for a header", () => {
    const patch = ["@@ -1,3 +1,3 @@", " keep", "--- not a header, a deleted line starting with --", "+++ not a header, an added line starting with ++", " tail"].join("\n");
    const result = parsePatch(patch);
    if (result.kind !== "lines") throw new Error("expected lines");
    expect([...result.added]).toEqual([2]);
    expect([...result.deletedAfter]).toEqual([1]);
  });

  it("ignores `\\ No newline at end of file` and headers before the first hunk", () => {
    const patch = [
      "diff --git a/x.ts b/x.ts",
      "index 1..2 100644",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1,2 +1,2 @@",
      " first",
      "-old",
      "\\ No newline at end of file",
      "+new",
      "\\ No newline at end of file",
    ].join("\n");
    const result = parsePatch(patch);
    if (result.kind !== "lines") throw new Error("expected lines");
    expect([...result.added]).toEqual([2]);
  });

  it("handles a hunk header without counts and a new file", () => {
    const result = parsePatch(["@@ -0,0 +1,3 @@", "+a", "+b", "+c"].join("\n"));
    if (result.kind !== "lines") throw new Error("expected lines");
    expect([...result.added]).toEqual([1, 2, 3]);
    const single = parsePatch(["@@ -1 +1 @@", "-a", "+b"].join("\n"));
    if (single.kind !== "lines") throw new Error("expected lines");
    expect([...single.added]).toEqual([1]);
  });

  it("agrees with the head text of a real `git diff` fixture", () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "ast", "shop-api", "scenarios");
    const [section] = parseGitDiff(readFileSync(join(dir, "wide-high-body.diff"), "utf8"));
    if (section?.patch === undefined || section.headText === undefined) throw new Error("fixture changed shape");
    const result = parsePatch(section.patch);
    if (result.kind !== "lines") throw new Error("expected lines");
    const headLines = section.headText.split("\n");
    const added = [...result.added];
    expect(added).toHaveLength(1);
    expect(headLines[(added[0] ?? 0) - 1]).toContain("toLocaleString");
  });
});

describe("changed-lines ranges", () => {
  // Head line 9 is context, `gone` was deleted between head lines 9 and 10, line 30 is context, line 31 is added.
  const lines = parsePatch(["@@ -9,3 +9,2 @@", " ctx", "-gone", " ctx", "@@ -30,1 +30,2 @@", " ctx", "+added"].join("\n"));

  it("counts an added line as a change to the range that holds it", () => {
    expect(isLineChanged(lines, 31)).toBe(true);
    expect(isLineChanged(lines, 30)).toBe(false);
    expect(isRangeChanged(lines, 28, 31)).toBe(true);
    expect(isRangeChanged(lines, 20, 30)).toBe(false);
  });

  it("counts a deletion only when it falls between two lines of the range", () => {
    expect(isRangeChanged(lines, 9, 12)).toBe(true);
    expect(isRangeChanged(lines, 5, 10)).toBe(true);
    expect(firstChangedLineIn(lines, 9, 12)).toBe(10); // the first head line after the deleted text
    expect(isRangeChanged(lines, 1, 9)).toBe(false); // ends before the deleted text
    expect(isRangeChanged(lines, 10, 15)).toBe(false); // starts after the deleted text
  });

  it("returns the smallest changed line of a range", () => {
    expect(firstChangedLineIn({ kind: "all" }, 7, 9)).toBe(7);
    expect(firstChangedLineIn(lines, 1, 100)).toBe(10);
    expect(firstChangedLineIn(lines, 12, 5)).toBeUndefined();
  });
});
