import { describe, expect, it } from "vitest";
import {
  AnalyzePrRequestSchema,
  BedrockReviewSchema,
  CandidateFindingSchema,
  FindingSchema,
  HistoryResponseSchema,
  RULESET_VERSION,
  ScanResultSchema,
  type ScanResult,
} from "../src/contracts.js";
import { LIMITS } from "../src/limits.js";

const SHA = "a".repeat(40);

const finding = {
  id: "0123456789abcdef",
  ruleId: "AST_MISSING_EXPORT",
  category: "blast-radius",
  severity: "CRITICAL",
  title: "Import of a removed export",
  file: "src/a.ts",
  line: 3,
  fix: { instruction: "Restore the export.", source: "rule" },
} as const;

const scan: ScanResult = {
  scanId: "6f1c2f2e-6b0e-4c6f-9d0e-0a1b2c3d4e5f",
  createdAt: "2026-12-01T10:00:00.000Z",
  source: "api",
  rulesetVersion: RULESET_VERSION,
  pr: {
    owner: "o",
    repo: "r",
    number: 1,
    url: "https://github.com/o/r/pull/1",
    title: "t",
    headSha: SHA,
    baseSha: "b".repeat(40),
  },
  kpis: { blastRadiusFiles: 1, estMonthlyDeltaUsd: -12.5, criticalRisks: 1, noiseFiltered: 0 },
  blastRadius: {
    changedFiles: [{ path: "src/b.ts", status: "modified" }],
    totalChangedFiles: 1,
    impacted: [{ file: "src/a.ts", depth: 1, via: "src/b.ts" }],
    totalImpacted: 1,
  },
  findings: [finding],
  verdict: { decision: "BLOCK", summary: "s", source: "deterministic" },
  limits: { truncated: false },
};

describe("contracts", () => {
  it("accepts a valid ScanResult and a history response containing it", () => {
    expect(ScanResultSchema.parse(scan)).toEqual(scan);
    expect(HistoryResponseSchema.parse({ scans: [scan] }).scans).toHaveLength(1);
  });

  it("rejects a ScanResult with an unknown source, a bad id, or an impacted depth over 3", () => {
    expect(ScanResultSchema.safeParse({ ...scan, source: "cli" }).success).toBe(false);
    expect(ScanResultSchema.safeParse({ ...scan, scanId: "not-a-uuid" }).success).toBe(false);
    const deep = { ...scan.blastRadius, impacted: [{ file: "a.ts", depth: 4, via: "b.ts" }] };
    expect(ScanResultSchema.safeParse({ ...scan, blastRadius: deep }).success).toBe(false);
  });

  it("limits findings, impacted files, and history to the design limits", () => {
    expect(ScanResultSchema.safeParse({ ...scan, findings: Array(LIMITS.maxFindings + 1).fill(finding) }).success).toBe(false);
    expect(HistoryResponseSchema.safeParse({ scans: Array(LIMITS.maxHistoryScans + 1).fill(scan) }).success).toBe(false);
  });

  it("FindingSchema is the strict form of CandidateFindingSchema (Requirement C3)", () => {
    expect(FindingSchema.safeParse(finding).success).toBe(true);
    expect(FindingSchema.safeParse({ ...finding, severity: "MEDIUM" }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...finding, file: "" }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...finding, line: 0 }).success).toBe(false);
    const { fix: _fix, ...withoutFix } = finding;
    expect(FindingSchema.safeParse(withoutFix).success).toBe(false);
    // The same value is still a valid candidate: the gate, not the type, decides to drop it.
    expect(CandidateFindingSchema.safeParse({ ...withoutFix, severity: "LOW", file: "", line: 0 }).success).toBe(true);
  });

  it("caps evidence at 300 characters", () => {
    expect(FindingSchema.safeParse({ ...finding, evidence: "x".repeat(300) }).success).toBe(true);
    expect(FindingSchema.safeParse({ ...finding, evidence: "x".repeat(301) }).success).toBe(false);
  });

  it("validates the request and the Bedrock reply shapes", () => {
    expect(AnalyzePrRequestSchema.safeParse({ prUrl: "https://github.com/o/r/pull/1" }).success).toBe(true);
    expect(AnalyzePrRequestSchema.safeParse({ prUrl: "x".repeat(301) }).success).toBe(false);
    expect(AnalyzePrRequestSchema.safeParse({}).success).toBe(false);
    expect(BedrockReviewSchema.safeParse({ summary: "ok", fixes: [{ findingId: "zzz", instruction: "do it" }] }).success).toBe(true);
    expect(BedrockReviewSchema.safeParse({ summary: "", fixes: [] }).success).toBe(false);
  });
});
