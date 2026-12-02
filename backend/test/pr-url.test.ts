import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parsePrUrl } from "../src/pr-url.js";

const ownerArb = fc.stringMatching(/^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,15}$/);
const repoArb = fc
  .stringMatching(/^[A-Za-z0-9._-]{1,60}$/)
  .filter((r) => r !== "." && r !== ".." && !r.toLowerCase().endsWith(".git"));
const numberArb = fc.integer({ min: 1, max: 999_999_999 });
const viewArb = fc.constantFrom("", "/files", "/commits");
const tailArb = fc.oneof(
  fc.constantFrom("", "?diff=split", "#discussion_r1", "?a=b#c", "#a?b"),
  fc.stringMatching(/^[A-Za-z0-9=&_.-]{0,20}$/).map((q) => `?${q}`),
);

describe("parsePrUrl (Property 7: round-trip)", () => {
  it("round-trips every generated valid URL to { owner, repo, number }", () => {
    fc.assert(
      fc.property(ownerArb, repoArb, numberArb, viewArb, tailArb, (owner, repo, number, view, tail) => {
        const url = `https://github.com/${owner}/${repo}/pull/${number}${view}${tail}`;
        expect(parsePrUrl(url)).toEqual({ owner, repo, number });
      }),
    );
  });

  it("accepts the documented forms", () => {
    const expected = { owner: "vercel", repo: "next.js", number: 12345 };
    expect(parsePrUrl("https://github.com/vercel/next.js/pull/12345")).toEqual(expected);
    expect(parsePrUrl("https://github.com/vercel/next.js/pull/12345/files")).toEqual(expected);
    expect(parsePrUrl("https://github.com/vercel/next.js/pull/12345/commits")).toEqual(expected);
    expect(parsePrUrl("https://github.com/vercel/next.js/pull/12345/files?diff=split#diff-abc")).toEqual(expected);
  });

  it("accepts the length boundaries (39-character owner, 100-character repo)", () => {
    const owner = `${"a".repeat(19)}-${"b".repeat(19)}`;
    expect(owner).toHaveLength(39);
    expect(parsePrUrl(`https://github.com/${owner}/${"r".repeat(100)}/pull/1`)).toEqual({
      owner,
      repo: "r".repeat(100),
      number: 1,
    });
  });
});

describe("parsePrUrl (Property 7: rejection)", () => {
  it.each([
    ["other host", "https://gitlab.com/o/r/pull/1"],
    ["lookalike host suffix", "https://github.com.evil.example/o/r/pull/1"],
    ["userinfo host confusion", "https://github.com@evil.example/o/r/pull/1"],
    ["subdomain", "https://www.github.com/o/r/pull/1"],
    ["http scheme", "http://github.com/o/r/pull/1"],
    ["no scheme", "github.com/o/r/pull/1"],
    ["uppercase scheme", "HTTPS://github.com/o/r/pull/1"],
    ["missing number", "https://github.com/o/r/pull/"],
    ["missing pull segment", "https://github.com/o/r"],
    ["issues instead of pull", "https://github.com/o/r/issues/1"],
    ["non-numeric number", "https://github.com/o/r/pull/abc"],
    ["zero", "https://github.com/o/r/pull/0"],
    ["leading zero", "https://github.com/o/r/pull/01"],
    ["negative", "https://github.com/o/r/pull/-1"],
    ["too many digits", "https://github.com/o/r/pull/1234567890"],
    ["unknown view", "https://github.com/o/r/pull/1/checks"],
    ["extra path after view", "https://github.com/o/r/pull/1/files/extra"],
    ["trailing slash", "https://github.com/o/r/pull/1/"],
    ["empty owner", "https://github.com//r/pull/1"],
    ["dot-dot repo", "https://github.com/o/../pull/1"],
    ["dot repo", "https://github.com/o/./pull/1"],
    ["path traversal after number", "https://github.com/o/r/pull/1/../../../etc/passwd"],
    ["path traversal in owner", "https://github.com/../r/pull/1"],
    ["encoded slash in repo", "https://github.com/o/r%2Fx/pull/1"],
    ["encoded slash in owner", "https://github.com/o%2Fx/r/pull/1"],
    ["encoded dot-dot", "https://github.com/o/%2e%2e/pull/1"],
    ["backslash", "https://github.com/o\\x/r/pull/1"],
    ["owner with leading hyphen", "https://github.com/-o/r/pull/1"],
    ["owner with trailing hyphen", "https://github.com/o-/r/pull/1"],
    ["owner with consecutive hyphens", "https://github.com/o--x/r/pull/1"],
    ["owner with underscore", "https://github.com/o_x/r/pull/1"],
    ["owner over 39 characters", `https://github.com/${"a".repeat(40)}/r/pull/1`],
    ["repo over 100 characters", `https://github.com/o/${"r".repeat(101)}/pull/1`],
    ["repo ending in .git", "https://github.com/o/r.git/pull/1"],
    ["repo with space", "https://github.com/o/r x/pull/1"],
    ["leading whitespace", " https://github.com/o/r/pull/1"],
    ["trailing newline", "https://github.com/o/r/pull/1\n"],
    ["whitespace in query", "https://github.com/o/r/pull/1?a b"],
    ["empty string", ""],
  ])("rejects %s", (_name, url) => {
    expect(parsePrUrl(url)).toBeNull();
  });

  it("rejects any string that does not start with the GitHub prefix", () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => !s.startsWith("https://github.com/")),
        (s) => {
          expect(parsePrUrl(s)).toBeNull();
        },
      ),
    );
  });

  it("never returns a value that contains a separator, dot-dot, or percent sign", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (tail) => {
        const parsed = parsePrUrl(`https://github.com/${tail}`);
        if (parsed === null) return;
        for (const part of [parsed.owner, parsed.repo]) {
          expect(part).not.toMatch(/[/\\%?#\s]/);
          expect(part).not.toBe("..");
        }
        expect(Number.isSafeInteger(parsed.number)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});
