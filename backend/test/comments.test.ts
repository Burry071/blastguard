import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ALL_LINES, NO_LINES, changedLines } from "../src/changed-lines.js";
import type { Finding, ScanResult } from "../src/contracts.js";
import {
  COMMENT_MARKER,
  MAX_COMMENT_CHARS,
  MAX_SUGGESTIONS,
  REVIEW_MARKER,
  codeSpan,
  escapeText,
  renderComment,
  reviewBody,
  suggestionBlock,
  suggestionComments,
  upsertComment,
} from "../src/github/comments.js";
import { GithubHttpError } from "../src/github/client.js";
import type { ChangedFile } from "../src/snapshot.js";
import { REF, fakeWriter } from "./helpers/fake-github.js";
import { finding } from "./helpers/findings.js";
import { scanResult } from "./helpers/scan.js";

const scanWith = (findings: Finding[], over: Partial<ScanResult> = {}): ScanResult =>
  scanResult({ findings, verdict: { decision: "BLOCK", summary: "BLOCK: 1 finding.", source: "deterministic" }, ...over });

const modified = (path: string, added: number[]): ChangedFile => ({ path, status: "modified", changed: changedLines(added) });

describe("escapeText", () => {
  it.each([
    ["a mention", "ping @octocat now", "ping @\u200boctocat now"],
    ["a team mention", "cc @acme/security", "cc @\u200bacme/security"],
    ["an issue reference", "fixes #123", "fixes \\#123"],
    ["a URL", "see https://evil.example/x", "see https:/\u200b/evil.example/x"],
    ["a www link", "visit www.evil.example", "visit www\u200b.evil.example"],
    ["HTML", "<img src=x onerror=alert(1)>", "\\<img src=x onerror=alert(1)\\>"],
    ["a table pipe", "a | b", "a \\| b"],
    ["a Markdown link", "[click](https://x.y)", "\\[click\\](https:/\u200b/x.y)"],
    ["an image", "![x](y)", "\\!\\[x\\](y)"],
    ["emphasis and code", "*bold* _it_ `code`", "\\*bold\\* \\_it\\_ \\`code\\`"],
    ["an HTML entity", "&amp; &#64;", "\\&amp; \\&\\#64;"],
    ["a backslash", "a\\b", "a\\\\b"],
    ["newlines and tabs", "a\nb\r\nc\td", "a b c d"],
  ])("neutralizes %s", (_name, input, expected) => {
    expect(escapeText(input)).toBe(expected);
  });

  it("never lets any text mention, link, cross-reference, or break out of a table cell (property)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 200 }), (text) => {
        const out = escapeText(text);
        expect(out).not.toMatch(/[\r\n\u2028\u2029]/);
        expect(out).not.toMatch(/@(?=[A-Za-z0-9_-])/); // nothing right after an @ can form a mention
        expect(out).not.toContain("://");
        expect(out).not.toMatch(/\bwww\./i);
        expect(out).not.toMatch(/(?<!\\)[<>|`]/); // every one of these has its own backslash
        expect(out).not.toMatch(/(?<!\\)#/);
      }),
      { numRuns: 500 },
    );
  });
});

describe("codeSpan", () => {
  it("wraps text in backticks, and uses a longer fence when the text holds backticks", () => {
    expect(codeSpan("src/a.ts:3")).toBe("`src/a.ts:3`");
    expect(codeSpan("a`b")).toBe("``a`b``");
    expect(codeSpan("a``b")).toBe("```a``b```");
  });

  it("pads text that starts or ends with a backtick, flattens newlines, and escapes pipes", () => {
    expect(codeSpan("`x`")).toBe("`` `x` ``");
    expect(codeSpan("a\nb")).toBe("`a b`");
    expect(codeSpan("a|b")).toBe("`a\\|b`");
  });

  it("is a single line that no content can end early (property)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 100 }), (text) => {
        const span = codeSpan(text);
        expect(span).not.toMatch(/[\r\n]/);
        const fence = /^`+/.exec(span)?.[0] ?? "";
        expect(span.endsWith(fence)).toBe(true);
        const inner = span.slice(fence.length, span.length - fence.length);
        const runs = [...inner.matchAll(/`+/g)].map((run) => run[0].length);
        expect(runs.every((length) => length !== fence.length)).toBe(true); // no run inside matches the fence
      }),
      { numRuns: 300 },
    );
  });
});

describe("renderComment", () => {
  const findings = [
    finding({ id: "0000000000000001", severity: "CRITICAL", file: "src/users/statement.ts", line: 1, ruleId: "AST_MISSING_EXPORT", fix: { instruction: "Restore parseMoney in src/lib/money.ts.", source: "rule" } }),
    finding({ id: "0000000000000002", severity: "HIGH", file: "infra/stack.ts", line: 15, ruleId: "COST_NAT_GATEWAY", fix: { instruction: "Use one NAT gateway.", source: "rule" } }),
  ];

  it("starts with the marker, then the verdict, the summary, the four KPIs, and the findings table", () => {
    const body = renderComment(scanWith(findings, { kpis: { blastRadiusFiles: 12, estMonthlyDeltaUsd: 1234.5, criticalRisks: 1, noiseFiltered: 3 } }));
    const lines = body.split("\n");
    expect(lines[0]).toBe(COMMENT_MARKER);
    expect(lines[1]).toBe("## BlastGuard: BLOCK");
    expect(body).toContain("> BLOCK: 1 finding.");
    expect(body).toContain("| Blast Radius | Est. AWS Delta | Critical Risks | Noise Filtered |");
    expect(body).toContain("| 12 files | +$1,234.50/mo | 1 | 3 |");
    expect(body).toContain("### Findings (2)");
    expect(body).toContain("| `src/users/statement.ts:1` | CRITICAL | `AST_MISSING_EXPORT` | Restore parseMoney in src/lib/money.ts. |");
    expect(body).toContain("| `infra/stack.ts:15` | HIGH | `COST_NAT_GATEWAY` | Use one NAT gateway. |");
    expect(body.indexOf("statement.ts")).toBeLessThan(body.indexOf("stack.ts")); // the order the gate gave
  });

  it("says there is nothing to report instead of showing an empty table", () => {
    const body = renderComment(scanWith([], { verdict: { decision: "PASS", summary: "PASS: no high or critical findings.", source: "deterministic" }, kpis: { blastRadiusFiles: 1, estMonthlyDeltaUsd: 0, criticalRisks: 0, noiseFiltered: 0 } }));
    expect(body).toContain("## BlastGuard: PASS");
    expect(body).toContain("| 1 file | $0.00/mo | 0 | 0 |");
    expect(body).toContain("No high or critical findings.");
    expect(body).not.toContain("### Findings");
  });

  it("links to the dashboard only when it is an https URL", () => {
    const scan = scanWith(findings);
    expect(renderComment(scan, "https://d111.cloudfront.net")).toContain("[Open the BlastGuard dashboard](https://d111.cloudfront.net/)");
    for (const unsafe of [undefined, "", "not a url", "http://d111.cloudfront.net", "javascript:alert(1)", "data:text/html,x"]) {
      expect(renderComment(scan, unsafe), String(unsafe)).not.toContain("dashboard](");
    }
  });

  it("notes a partial scan, with the reason", () => {
    const body = renderComment(scanWith(findings, { limits: { truncated: true, reason: "more than 3 source files" } }));
    expect(body).toContain("_Partial scan: more than 3 source files._");
    expect(renderComment(scanWith(findings))).not.toContain("Partial scan");
  });

  it("escapes everything a PR author controls: summary, paths, rule fixes, and the partial-scan reason", () => {
    const hostile = [
      finding({ id: "0000000000000003", file: "src/@everyone|x`y.ts", line: 4, fix: { instruction: "ping @acme/security | see https://evil.example #1\nsecond line <b>x</b>", source: "bedrock" } }),
    ];
    const body = renderComment(
      scanWith(hostile, {
        verdict: { decision: "BLOCK", summary: "Merge now @octocat https://evil.example", source: "bedrock" },
        limits: { truncated: true, reason: "@team <script>" },
      }),
    );
    const row = body.split("\n").find((line) => line.includes("second line")) ?? "";
    const cells = row.split(/(?<!\\)\|/);
    expect(cells).toHaveLength(6); // a leading and a trailing empty cell around four real ones: nothing broke the row
    // The path is one code span, where `@everyone` is literal text and cannot mention anyone.
    const location = cells[1] ?? "";
    expect(location.trim()).toBe("``src/@everyone\\|x`y.ts:4``");
    // Everything else, the summary, the fix, and the partial-scan note included, is escaped text.
    const outsideCode = body.replace(location, "");
    expect(/@(?=[A-Za-z0-9_-])/.test(outsideCode)).toBe(false);
    expect(outsideCode.includes("://")).toBe(false);
    expect(outsideCode.includes("<script>") || outsideCode.includes("<b>")).toBe(false);
  });

  it("keeps the whole comment under GitHub's limit, cutting findings from the bottom, never the header", () => {
    // 50 findings with 500-character fixes are only ~30 KB; it takes long file paths to reach the limit.
    const longDir = "d".repeat(900);
    const many = Array.from({ length: 50 }, (_, i) =>
      finding({ id: i.toString(16).padStart(16, "0"), file: `${longDir}/f${i}.ts`, line: i + 1, fix: { instruction: "word ".repeat(100).trim(), source: "bedrock" } }),
    );
    const everything = many.map((f) => `| \`${f.file}:${f.line}\` | ${f.severity} | \`${f.ruleId}\` | ${f.fix.instruction} |`).join("\n");
    expect(everything.length).toBeGreaterThan(MAX_COMMENT_CHARS); // so the cut is really needed

    const body = renderComment(scanWith(many));
    expect(body.length <= MAX_COMMENT_CHARS).toBe(true);
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(/_\d+ more findings? not shown\. Open the dashboard for the full list\._/.test(body)).toBe(true);
    expect(body.includes(`${longDir}/f0.ts:1`)).toBe(true); // the most severe stay
    expect(body.includes(`${longDir}/f49.ts:50`)).toBe(false); // the cut comes from the bottom
    expect(body.includes("not shown")).toBe(true);
    expect(renderComment(scanWith(many.slice(0, 3))).includes("not shown")).toBe(false);
  });

  it("stays under the limit even when the header alone is too long", () => {
    const body = renderComment(scanWith([], { verdict: { decision: "BLOCK", summary: "s".repeat(1200), source: "bedrock" }, limits: { truncated: true, reason: "r".repeat(500) } }));
    expect(body.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
  });
});

describe("upsertComment (Requirement 2.6: exactly one comment)", () => {
  it("creates the comment when the PR has none of ours", async () => {
    const github = fakeWriter();
    github.addForeignComment("LGTM");
    github.addForeignComment("Please add tests");
    expect(await upsertComment(github, REF, `${COMMENT_MARKER}\nfirst`)).toEqual({ action: "created" });
    expect(github.comments).toHaveLength(3);
    expect(github.comments.at(-1)).toMatchObject({ body: `${COMMENT_MARKER}\nfirst`, mine: true });
  });

  it("edits it in place on the next push: still exactly one comment", async () => {
    const github = fakeWriter();
    await upsertComment(github, REF, `${COMMENT_MARKER}\nfirst`);
    const second = await upsertComment(github, REF, `${COMMENT_MARKER}\nsecond`);
    await upsertComment(github, REF, `${COMMENT_MARKER}\nthird`);
    expect(second.action).toBe("updated");
    expect(github.comments.filter((c) => c.body.startsWith(COMMENT_MARKER))).toEqual([expect.objectContaining({ body: `${COMMENT_MARKER}\nthird` })]);
    expect(github.calls.filter((call) => call === "create")).toHaveLength(1);
  });

  it("finds the comment on a later page, and ignores comments that merely mention the marker", async () => {
    const github = fakeWriter();
    github.addForeignComment(`quoting the bot: ${COMMENT_MARKER}`);
    await upsertComment(github, REF, `${COMMENT_MARKER}\nours`);
    expect(github.comments).toHaveLength(2);
    expect(github.comments[0]?.body).toBe(`quoting the bot: ${COMMENT_MARKER}`); // untouched
  });

  it("is not stopped by someone else's comment that starts with the marker", async () => {
    const github = fakeWriter();
    const foreign = github.addForeignComment(`${COMMENT_MARKER}\nI got here first`);
    expect(await upsertComment(github, REF, `${COMMENT_MARKER}\nreal`)).toEqual({ action: "created" }); // the edit is refused, so it posts its own
    expect(github.comments.find((c) => c.id === foreign)?.body).toBe(`${COMMENT_MARKER}\nI got here first`);

    // On the next push the bot finds its own comment behind the foreign one and keeps editing it.
    expect((await upsertComment(github, REF, `${COMMENT_MARKER}\nreal v2`)).action).toBe("updated");
    expect(github.comments.filter((c) => c.mine)).toEqual([expect.objectContaining({ body: `${COMMENT_MARKER}\nreal v2` })]);
    expect(github.comments).toHaveLength(2);
  });

  it("gives up on foreign marker comments after 5 attempts and posts its own", async () => {
    const github = fakeWriter();
    for (let i = 0; i < 8; i++) github.addForeignComment(`${COMMENT_MARKER}\nspam ${i}`);
    await upsertComment(github, REF, `${COMMENT_MARKER}\nreal`);
    expect(github.calls.filter((call) => call.startsWith("update:"))).toHaveLength(5);
    expect(github.calls.filter((call) => call === "create")).toHaveLength(1);
  });

  it("does not post a second comment when an edit fails for any reason but ownership", async () => {
    const github = fakeWriter();
    await upsertComment(github, REF, `${COMMENT_MARKER}\nfirst`);
    github.commentFailures.push(new GithubHttpError("GITHUB_UNAVAILABLE", "GitHub returned HTTP 502.", 502));
    await expect(upsertComment(github, REF, `${COMMENT_MARKER}\nsecond`)).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
    expect(github.comments.filter((c) => c.body.startsWith(COMMENT_MARKER))).toHaveLength(1);
    expect(github.calls.filter((call) => call === "create")).toHaveLength(1);
  });
});

describe("suggestions", () => {
  it("uses a fence longer than any run of backticks in the code, so the block cannot be closed early", () => {
    expect(suggestionBlock("  publicReadAccess: false,")).toBe("```suggestion\n  publicReadAccess: false,\n```");
    expect(suggestionBlock("const s = `a`;")).toBe("```suggestion\nconst s = `a`;\n```");
    expect(suggestionBlock("x = ```y```;")).toBe("````suggestion\nx = ```y```;\n````");
    expect(suggestionBlock("x = ````y````;")).toBe("`````suggestion\nx = ````y````;\n`````");
  });

  const risky = (over: Partial<Finding> = {}): Finding =>
    finding({ id: "00000000000000a1", severity: "CRITICAL", category: "security", ruleId: "SEC_S3_PUBLIC_ACCESS", file: "infra/stack.ts", line: 53, title: "S3 bucket grants public read access", fix: { instruction: "Keep every public access block on.", replacement: "      publicReadAccess: false,", source: "rule" }, ...over });

  it("suggests a fix only on a line the PR added, in a file the PR changed", () => {
    const scan = scanWith([risky(), risky({ id: "00000000000000a2", line: 54 }), risky({ id: "00000000000000a3", file: "infra/other.ts" })]);
    const comments = suggestionComments(scan, [modified("infra/stack.ts", [52, 53])]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ path: "infra/stack.ts", line: 53 });
    expect(comments[0]?.body).toContain("**BlastGuard CRITICAL: S3 bucket grants public read access**");
    expect(comments[0]?.body).toContain("```suggestion\n      publicReadAccess: false,\n```");
  });

  it("offers nothing where GitHub shows no diff line to comment on", () => {
    const scan = scanWith([risky()]);
    expect(suggestionComments(scan, [{ path: "infra/stack.ts", status: "modified", changed: ALL_LINES }])).toEqual([]); // the diff was left out
    expect(suggestionComments(scan, [{ path: "infra/stack.ts", status: "renamed", previousPath: "infra/old.ts", changed: NO_LINES }])).toEqual([]);
    expect(suggestionComments(scan, [{ path: "infra/stack.ts", status: "removed", changed: changedLines([53]) }])).toEqual([]);
    expect(suggestionComments(scan, [])).toEqual([]);
  });

  it("skips a finding with no replacement, a multi-line replacement, and a blank one", () => {
    const scan = scanWith([
      risky({ id: "00000000000000b1", line: 1, fix: { instruction: "No replacement.", source: "rule" } }),
      risky({ id: "00000000000000b2", line: 2, fix: { instruction: "Two lines.", replacement: "a\nb", source: "bedrock" } }),
      risky({ id: "00000000000000b3", line: 3, fix: { instruction: "Blank.", replacement: "   ", source: "bedrock" } }),
      risky({ id: "00000000000000b4", line: 4 }),
    ]);
    expect(suggestionComments(scan, [modified("infra/stack.ts", [1, 2, 3, 4])]).map((c) => c.line)).toEqual([4]);
  });

  it("makes at most one suggestion per line, and at most 20 per review", () => {
    const duplicate = scanWith([risky(), risky({ id: "00000000000000a9", ruleId: "SEC_OTHER" })]);
    expect(suggestionComments(duplicate, [modified("infra/stack.ts", [53])])).toHaveLength(1);

    const many = scanWith(Array.from({ length: 40 }, (_, i) => risky({ id: i.toString(16).padStart(16, "0"), line: i + 1 })));
    const comments = suggestionComments(many, [modified("infra/stack.ts", Array.from({ length: 40 }, (_, i) => i + 1))]);
    expect(comments).toHaveLength(MAX_SUGGESTIONS);
    expect(comments.map((c) => c.line)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it("escapes the title and fix in the comment around the suggestion, but not the code inside it", () => {
    const scan = scanWith([risky({ title: "bucket @octocat <b>", fix: { instruction: "see https://evil.example", replacement: "  acl = \"private\" # @keep", source: "rule" } })]);
    const [comment] = suggestionComments(scan, [modified("infra/stack.ts", [53])]);
    expect(comment?.body).not.toMatch(/@(?=octocat)/);
    expect(comment?.body).not.toContain("://");
    expect(comment?.body).toContain('```suggestion\n  acl = "private" # @keep\n```'); // the code is exactly what will be committed
  });

  it("words the review body for the count, and carries the review marker", () => {
    expect(reviewBody(1)).toContain(REVIEW_MARKER);
    expect(reviewBody(1)).toContain("1 one-click fix for");
    expect(reviewBody(3)).toContain("3 one-click fixes for");
  });
});
