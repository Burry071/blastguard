/**
 * The comment bot's writes to a pull request (Requirement 2): one summary comment, and one suggestion review.
 *
 * Everything a PR author controls (file paths, titles, source lines, fix wording from a model) reaches GitHub's
 * Markdown renderer, so every such string is escaped first. Without that, a finding could `@mention` a team,
 * reference an unrelated issue (a backlink on that issue), or smuggle in a link or an HTML tag.
 */
import type { Finding, ScanResult } from "../contracts.js";
import { formatUsd } from "../pipeline/verdict.js";
import type { PrCoordinates } from "../pr-url.js";
import type { ChangedFile } from "../snapshot.js";
import { GithubHttpError, type GithubWritePort, type ReviewComment } from "./client.js";

/** The first line of the summary comment. It is how the bot finds its own comment again. */
export const COMMENT_MARKER = "<!-- blastguard:summary -->";
export const REVIEW_MARKER = "<!-- blastguard:review -->";
/** GitHub rejects a comment over 65,536 characters; this leaves room for the closing lines. */
export const MAX_COMMENT_CHARS = 60_000;
/** Suggestions in one review. More would be a wall of inline comments, and a review is all-or-nothing. */
export const MAX_SUGGESTIONS = 20;
/** Marker comments tried for an edit before the bot gives up and posts its own. */
const MAX_UPDATE_ATTEMPTS = 5;

const ZERO_WIDTH_SPACE = "\u200b";

// ---- Escaping --------------------------------------------------------------------------------------

/**
 * Text that is safe to place in Markdown: it renders as the characters it contains and does nothing else.
 * Newlines become spaces (a newline would end a table row), Markdown and HTML punctuation is backslash-escaped,
 * and `@`, `://`, `www.`, and `#` are broken so they cannot mention, link, or cross-reference.
 */
export function escapeText(text: string): string {
  return text
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\\`*_{}[\]<>|~#&!]/g, (character) => `\\${character}`)
    .replace(/@/g, `@${ZERO_WIDTH_SPACE}`)
    .replace(/:\/\//g, `:/${ZERO_WIDTH_SPACE}/`)
    .replace(/\bwww\./gi, (match) => `${match.slice(0, 3)}${ZERO_WIDTH_SPACE}.`)
    .trim();
}

/** An inline code span. Code spans cannot mention or link, but a backtick or a pipe inside one must be handled. */
export function codeSpan(text: string): string {
  const flat = text.replace(/[\r\n\t\u2028\u2029]+/g, " ").replace(/\|/g, "\\|");
  const longestRun = Math.max(0, ...[...flat.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longestRun + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") || (flat.startsWith(" ") && flat.endsWith(" ") && flat.trim() !== "") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

// ---- The summary comment ---------------------------------------------------------------------------

function findingRow(finding: Finding): string {
  const location = codeSpan(`${finding.file}:${finding.line}`);
  return `| ${location} | ${finding.severity} | ${codeSpan(finding.ruleId)} | ${escapeText(finding.fix.instruction)} |`;
}

function dashboardLink(url: string | undefined): string {
  if (url === undefined) return "";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? `\n[Open the BlastGuard dashboard](${parsed.href})\n` : "";
  } catch {
    return "";
  }
}

/**
 * The comment body: the verdict, the four KPIs, the findings table, the executive summary, and a dashboard
 * link. It starts with `COMMENT_MARKER` and never exceeds `MAX_COMMENT_CHARS`; a findings table too long to
 * fit is cut from the bottom (the findings are sorted most severe first) with a note.
 */
export function renderComment(scan: ScanResult, dashboardUrl?: string): string {
  const { kpis, verdict, findings, limits } = scan;
  const head = [
    COMMENT_MARKER,
    `## BlastGuard: ${verdict.decision}`,
    "",
    `> ${escapeText(verdict.summary)}`,
    "",
    "| Blast Radius | Est. AWS Delta | Critical Risks | Noise Filtered |",
    "| ---: | ---: | ---: | ---: |",
    `| ${kpis.blastRadiusFiles} file${kpis.blastRadiusFiles === 1 ? "" : "s"} | ${formatUsd(kpis.estMonthlyDeltaUsd)}/mo | ${kpis.criticalRisks} | ${kpis.noiseFiltered} |`,
    "",
  ].join("\n");

  const partial = limits.truncated ? `\n_Partial scan: ${escapeText(limits.reason ?? "an analysis limit was reached")}._\n` : "";
  const tail = `${partial}${dashboardLink(dashboardUrl)}`;

  if (findings.length === 0) return `${head}No high or critical findings.\n${tail}`;

  const table = (count: number): string => {
    const omitted = findings.length - count;
    return [
      `### Findings (${findings.length})`,
      "",
      "| Location | Severity | Rule | Fix |",
      "| --- | --- | --- | --- |",
      ...findings.slice(0, count).map(findingRow),
      ...(omitted > 0 ? ["", `_${omitted} more finding${omitted === 1 ? "" : "s"} not shown. Open the dashboard for the full list._`] : []),
      "",
    ].join("\n");
  };

  // Show as many findings as fit, most severe first.
  for (let count = findings.length; count > 0; count--) {
    const body = `${head}${table(count)}${tail}`;
    if (body.length <= MAX_COMMENT_CHARS) return body;
  }
  return `${head}${table(0)}${tail}`.slice(0, MAX_COMMENT_CHARS);
}

export interface UpsertResult {
  readonly action: "created" | "updated";
  /** The comment that was edited. Absent when a new one was created. */
  readonly commentId?: number;
}

/**
 * Makes sure the pull request has one BlastGuard comment with this body. It edits the first comment that starts
 * with the marker and that it is allowed to edit, and creates one only when there is none. Anyone can post a
 * comment that starts with the marker, but only the bot can edit its own: a `403` or `404` on an edit means the
 * comment belongs to someone else, so the bot moves on to the next marker comment, and finally posts its own.
 */
export async function upsertComment(github: GithubWritePort, ref: PrCoordinates, body: string, signal?: AbortSignal): Promise<UpsertResult> {
  const comments = await github.listIssueComments(ref, signal);
  const candidates = comments.filter((comment) => comment.body.trimStart().startsWith(COMMENT_MARKER)).slice(0, MAX_UPDATE_ATTEMPTS);

  for (const comment of candidates) {
    try {
      await github.updateIssueComment(ref, comment.id, body, signal);
      return { action: "updated", commentId: comment.id };
    } catch (cause) {
      const notOurs = cause instanceof GithubHttpError && (cause.httpStatus === 403 || cause.httpStatus === 404);
      if (!notOurs) throw cause;
    }
  }
  await github.createIssueComment(ref, body, signal);
  return { action: "created" };
}

// ---- Suggestions ----------------------------------------------------------------------------------------

/** A GitHub suggestion block. The fence is longer than any run of backticks in the code, so it cannot be closed early. */
export function suggestionBlock(replacement: string): string {
  const longestRun = Math.max(0, ...[...replacement.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}suggestion\n${replacement}\n${fence}`;
}

/**
 * One inline comment for each finding that sits on a line this PR added and carries a one-line replacement.
 * Only a line GitHub shows in the diff can be commented on, and the added lines are exactly those the PR
 * touched, so a finding anywhere else (an unchanged file, a deleted line, a file whose diff GitHub left out)
 * gets no suggestion. At most one suggestion per line, and at most `MAX_SUGGESTIONS` in all.
 */
export function suggestionComments(scan: ScanResult, changes: readonly ChangedFile[]): ReviewComment[] {
  const added = new Map<string, ReadonlySet<number>>();
  for (const change of changes) {
    if (change.status !== "removed" && change.changed.kind === "lines") added.set(change.path, change.changed.added);
  }

  const comments: ReviewComment[] = [];
  const seen = new Set<string>();
  for (const finding of scan.findings) {
    const replacement = finding.fix.replacement;
    if (replacement === undefined || /[\r\n]/.test(replacement) || replacement.trim() === "") continue;
    if (added.get(finding.file)?.has(finding.line) !== true) continue;
    const place = `${finding.file}:${finding.line}`;
    if (seen.has(place)) continue;
    seen.add(place);
    comments.push({
      path: finding.file,
      line: finding.line,
      body: `**BlastGuard ${finding.severity}: ${escapeText(finding.title)}**\n\n${escapeText(finding.fix.instruction)}\n\n${suggestionBlock(replacement)}`,
    });
    if (comments.length === MAX_SUGGESTIONS) break;
  }
  return comments;
}

export function reviewBody(count: number): string {
  return `${REVIEW_MARKER}\nBlastGuard has ${count} one-click fix${count === 1 ? "" : "es"} for findings on lines this pull request changed.`;
}
