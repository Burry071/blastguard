/** Valid scan results for the store and pipeline tests, including adversarial ones built to be huge. */
import { RULESET_VERSION, type Finding, type ScanResult } from "../../src/contracts.js";

export const HEAD_SHA = "a".repeat(40);
export const BASE_SHA = "b".repeat(40);

export function scanId(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** An ISO timestamp `minutes` after a fixed start, so ordering by time is easy to reason about. */
export function at(minutes: number): string {
  return new Date(Date.UTC(2026, 11, 1, 10, 0, 0) + minutes * 60_000).toISOString();
}

export function scanResult(over: Partial<ScanResult> = {}): ScanResult {
  return {
    scanId: scanId(1),
    createdAt: at(0),
    source: "api",
    rulesetVersion: RULESET_VERSION,
    pr: { owner: "Acme", repo: "Shop", number: 42, url: "https://github.com/Acme/Shop/pull/42", title: "Add NAT gateways", author: "octocat", headSha: HEAD_SHA, baseSha: BASE_SHA },
    kpis: { blastRadiusFiles: 3, estMonthlyDeltaUsd: 65.7, criticalRisks: 0, noiseFiltered: 1 },
    blastRadius: {
      changedFiles: [{ path: "infra/stack.ts", status: "modified" }],
      totalChangedFiles: 1,
      impacted: [{ file: "src/main.ts", depth: 1, via: "infra/stack.ts" }],
      totalImpacted: 1,
    },
    findings: [
      {
        id: "0123456789abcdef",
        ruleId: "COST_NAT_GATEWAY",
        category: "cost",
        severity: "HIGH",
        title: "Raises cost by $65.70/mo",
        file: "infra/stack.ts",
        line: 15,
        evidence: "natGateways: 3,",
        fix: { instruction: "Use one NAT gateway.", source: "rule" },
        monthlyUsdDelta: 65.7,
      },
    ],
    verdict: { decision: "REVIEW", summary: "REVIEW: 1 finding.", source: "deterministic" },
    limits: { truncated: false },
    ...over,
  };
}

export type TextKind = "plain" | "control" | "emoji";

/** Text of `length` UTF-16 units. `control` escapes to 6 JSON bytes per unit, `emoji` is 4 UTF-8 bytes per pair. */
export function text(kind: TextKind, length: number): string {
  if (kind === "control") return "\u0001".repeat(length);
  if (kind === "emoji") return "\u{1F600}".repeat(Math.floor(length / 2)) + (length % 2 === 1 ? "x" : "");
  return "x".repeat(length);
}

export interface HugeOptions {
  readonly changedFiles: number;
  readonly pathLength: number;
  readonly findings: number;
  readonly kind: TextKind;
  /** Impacted files listed (at most 200 are valid). */
  readonly impacted?: number;
}

const pad = (tag: string, length: number): string => `${tag}/${"p".repeat(length)}`.slice(0, Math.max(1, length));

/** A result that fills every field to its contract maximum, as an attacker could. */
export function hugeScan({ changedFiles, pathLength, findings, kind, impacted = 200 }: HugeOptions): ScanResult {
  const finding = (i: number): Finding => ({
    id: i.toString(16).padStart(16, "0"),
    ruleId: "R".repeat(64),
    category: "security",
    severity: i < 10 ? "CRITICAL" : "HIGH",
    title: text(kind, 200),
    file: pad(`f${i}`, pathLength),
    line: i + 1,
    evidence: text(kind, 300),
    fix: { instruction: text(kind, 500), replacement: text(kind, 2000), source: "bedrock" },
    monthlyUsdDelta: 123456.78,
  });
  return scanResult({
    pr: { owner: "o".repeat(39), repo: "r".repeat(100), number: 123456, url: "https://github.com/o/r/pull/123456", title: text(kind, 512), author: "a".repeat(39), headSha: HEAD_SHA, baseSha: BASE_SHA },
    kpis: { blastRadiusFiles: 99999, estMonthlyDeltaUsd: 1234567.89, criticalRisks: 10, noiseFiltered: 99999 },
    blastRadius: {
      changedFiles: Array.from({ length: changedFiles }, (_, i) => ({ path: pad(`c${i}`, pathLength), status: "modified" as const })),
      totalChangedFiles: changedFiles,
      impacted: Array.from({ length: impacted }, (_, i) => ({ file: pad(`i${i}`, pathLength), depth: 3, via: pad(`v${i}`, pathLength) })),
      totalImpacted: impacted,
    },
    findings: Array.from({ length: findings }, (_, i) => finding(i)),
    verdict: { decision: "BLOCK", summary: text(kind, 1200), source: "bedrock", modelId: "m".repeat(200) },
    limits: { truncated: false },
  });
}
