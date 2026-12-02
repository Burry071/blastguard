/**
 * Deterministic verdict, fixed-template summary, and finding IDs (architecture.md, section 1).
 * Bedrock never decides any of these; it only rewrites the summary text afterwards.
 */
import { createHash } from "node:crypto";
import type { Finding, Kpis, Verdict } from "../contracts.js";
import { compareStrings } from "../compare.js";

/** `BLOCK` if any CRITICAL finding, `REVIEW` if any HIGH finding, otherwise `PASS`. */
export function decide(findings: readonly Pick<Finding, "severity">[]): Verdict["decision"] {
  if (findings.some((f) => f.severity === "CRITICAL")) return "BLOCK";
  if (findings.some((f) => f.severity === "HIGH")) return "REVIEW";
  return "PASS";
}

export interface FindingIdParts {
  readonly ruleId: string;
  readonly file: string;
  readonly line: number;
  /** Rule-specific value that tells apart two findings of one rule on one line. Empty when unneeded. */
  readonly discriminator?: string;
}

/** First 16 hex characters of SHA-256 over the parts, NUL-separated so field boundaries are unambiguous. */
export function findingId(parts: FindingIdParts): string {
  const input = [parts.ruleId, parts.file, String(parts.line), parts.discriminator ?? ""].join("\0");
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

const SUMMARY_MAX_LENGTH = 1200;
const TOP_FINDINGS = 3;

/** `+$32.85`, `-$1,200.00`, `$0.00`. Locale-independent. */
export function formatUsd(amount: number): string {
  const rounded = Math.round(Math.abs(amount) * 100) / 100;
  const [whole = "0", cents = "00"] = rounded.toFixed(2).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const sign = rounded === 0 ? "" : amount < 0 ? "-" : "+";
  return `${sign}$${grouped}.${cents}`;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** Fixed-template summary, always at most 1200 characters. `findings` must already be sorted by the gate. */
export function deterministicSummary(kpis: Kpis, findings: readonly Finding[]): string {
  const decision = decide(findings);
  const tail =
    `Blast radius: ${count(kpis.blastRadiusFiles, "file")}. ` +
    `Est. AWS delta: ${formatUsd(kpis.estMonthlyDeltaUsd)}/mo. ` +
    `Noise filtered: ${kpis.noiseFiltered}.`;

  if (findings.length === 0) {
    return `PASS: no high or critical findings. ${tail}`;
  }

  const critical = findings.filter((f) => f.severity === "CRITICAL").length;
  const high = findings.length - critical;
  const byCategory = new Map<string, number>();
  for (const f of findings) byCategory.set(f.category, (byCategory.get(f.category) ?? 0) + 1);
  const categories = [...byCategory.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([category, n]) => `${category}: ${n}`)
    .join(", ");
  const top = findings
    .slice(0, TOP_FINDINGS)
    .map((f) => `${f.file}:${f.line} ${f.ruleId}`)
    .join("; ");

  const summary =
    `${decision}: ${count(findings.length, "finding")} (${critical} critical, ${high} high) in ${categories}. ` +
    `${tail} Top findings: ${top}.`;
  return summary.length <= SUMMARY_MAX_LENGTH ? summary : `${summary.slice(0, SUMMARY_MAX_LENGTH - 3)}...`;
}
