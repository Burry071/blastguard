import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CandidateFindingSchema,
  FindingSchema,
  type CandidateFinding,
  type Finding,
  type Kpis,
} from "../src/contracts.js";
import { LIMITS } from "../src/limits.js";
import { applyGate, compareFindings } from "../src/pipeline/gate.js";
import { decide, deterministicSummary, findingId, formatUsd } from "../src/pipeline/verdict.js";

const severityArb = fc.constantFrom("LOW", "MEDIUM", "HIGH", "CRITICAL" as const);
const categoryArb = fc.constantFrom("blast-radius", "cost", "security" as const);

const fixArb = fc.record({
  instruction: fc.oneof(fc.constant(""), fc.string({ minLength: 1, maxLength: 40 })),
  source: fc.constant("rule" as const),
});

/** Candidates that deliberately include every way to fail the gate. */
const candidateArb: fc.Arbitrary<CandidateFinding> = fc.record({
  id: fc.stringMatching(/^[0-9a-f]{16}$/),
  ruleId: fc.constantFrom("AST_MISSING_EXPORT", "COST_NAT_GATEWAY", "SEC_OPEN_INGRESS", "COST_EKS_CLUSTER"),
  category: categoryArb,
  severity: severityArb,
  title: fc.string({ minLength: 1, maxLength: 30 }),
  file: fc.oneof(fc.constant(""), fc.constantFrom("a.ts", "src/b.ts", "infra/stack.ts", "main.tf")),
  line: fc.integer({ min: -2, max: 40 }),
  fix: fc.option(fixArb, { nil: undefined }),
});

const uniqueCandidatesArb = fc.uniqueArray(candidateArb, { selector: (c) => c.id, maxLength: 120 });

function gatedOracle(c: CandidateFinding): boolean {
  return (
    (c.severity === "HIGH" || c.severity === "CRITICAL") &&
    c.file !== "" &&
    c.line >= 1 &&
    c.fix !== undefined &&
    c.fix.instruction !== ""
  );
}

describe("applyGate (Property 2: soundness and conservation)", () => {
  it("emits only HIGH/CRITICAL findings with a file, a 1-based line, and a fix", () => {
    fc.assert(
      fc.property(uniqueCandidatesArb, (candidates) => {
        const { findings } = applyGate(candidates);
        for (const f of findings) {
          expect(FindingSchema.safeParse(f).success).toBe(true);
          expect(["HIGH", "CRITICAL"]).toContain(f.severity);
          expect(f.file.length).toBeGreaterThan(0);
          expect(f.line).toBeGreaterThanOrEqual(1);
          expect(f.fix.instruction.length).toBeGreaterThan(0);
        }
      }),
    );
  });

  it("conserves candidates: emitted + noiseFiltered + cappedOut = candidates", () => {
    fc.assert(
      fc.property(uniqueCandidatesArb, (candidates) => {
        const result = applyGate(candidates);
        expect(result.findings.length + result.noiseFiltered + result.cappedOut).toBe(candidates.length);
        expect(result.noiseFiltered).toBe(candidates.filter((c) => !gatedOracle(c)).length);
      }),
    );
  });

  it("is independent of input order and returns sorted output", () => {
    fc.assert(
      fc.property(uniqueCandidatesArb, fc.nat(), (candidates, seed) => {
        const reversed = [...candidates].reverse();
        const rotated = candidates.length === 0 ? [] : [...candidates.slice(seed % candidates.length), ...candidates.slice(0, seed % candidates.length)];
        const expected = applyGate(candidates);
        expect(applyGate(reversed)).toEqual(expected);
        expect(applyGate(rotated)).toEqual(expected);
        for (let i = 1; i < expected.findings.length; i++) {
          expect(compareFindings(expected.findings[i - 1]!, expected.findings[i]!)).toBeLessThanOrEqual(0);
        }
      }),
    );
  });

  it("caps at 50 findings, keeps the most severe, and reports the cap", () => {
    const make = (i: number, severity: "HIGH" | "CRITICAL"): CandidateFinding => ({
      id: i.toString(16).padStart(16, "0"),
      ruleId: "COST_NAT_GATEWAY",
      category: "cost",
      severity,
      title: "t",
      file: `f${String(i).padStart(3, "0")}.ts`,
      line: 1,
      fix: { instruction: "fix", source: "rule" },
    });
    const candidates = [
      ...Array.from({ length: 60 }, (_, i) => make(i, "HIGH")),
      ...Array.from({ length: 10 }, (_, i) => make(100 + i, "CRITICAL")),
      { ...make(500, "HIGH"), line: 0 },
    ];
    const result = applyGate(candidates);
    expect(result.findings).toHaveLength(LIMITS.maxFindings);
    expect(result.truncated).toBe(true);
    expect(result.cappedOut).toBe(20);
    expect(result.noiseFiltered).toBe(1);
    expect(result.criticalRisks).toBe(10);
    expect(result.findings.slice(0, 10).every((f) => f.severity === "CRITICAL")).toBe(true);
  });

  it("orders by severity, category, file, line, then rule ID", () => {
    const base = { title: "t", fix: { instruction: "fix", source: "rule" as const } };
    const c = (id: string, over: Partial<CandidateFinding>): CandidateFinding => ({
      id,
      ruleId: "R",
      category: "cost",
      severity: "HIGH",
      file: "b.ts",
      line: 5,
      ...base,
      ...over,
    });
    const sorted = applyGate([
      c("0000000000000007", { ruleId: "B" }),
      c("0000000000000006", { ruleId: "A" }),
      c("0000000000000005", { line: 9 }),
      c("0000000000000004", { file: "a.ts" }),
      c("0000000000000003", { category: "blast-radius" }),
      c("0000000000000002", { severity: "CRITICAL", category: "security", file: "z.ts" }),
    ]).findings.map((f) => f.id);
    expect(sorted).toEqual([
      "0000000000000002", // CRITICAL first
      "0000000000000003", // blast-radius < cost
      "0000000000000004", // a.ts < b.ts
      "0000000000000006", // line 5, rule A
      "0000000000000007", // line 5, rule B
      "0000000000000005", // line 9
    ]);
  });

  it("returns an empty, untruncated result for no candidates", () => {
    expect(applyGate([])).toEqual({ findings: [], noiseFiltered: 0, cappedOut: 0, truncated: false, criticalRisks: 0 });
  });
});

const gatedFindingArb: fc.Arbitrary<Finding> = fc.record({
  id: fc.stringMatching(/^[0-9a-f]{16}$/),
  ruleId: fc.constant("COST_NAT_GATEWAY"),
  category: categoryArb,
  severity: fc.constantFrom("HIGH", "CRITICAL" as const),
  title: fc.constant("t"),
  file: fc.constant("a.ts"),
  line: fc.integer({ min: 1, max: 100 }),
  fix: fc.constant({ instruction: "fix", source: "rule" as const }),
});

describe("decide (Property 3: verdict)", () => {
  it("is BLOCK exactly when a CRITICAL finding exists, REVIEW when only HIGH, otherwise PASS", () => {
    fc.assert(
      fc.property(fc.array(gatedFindingArb, { maxLength: 30 }), (findings) => {
        const hasCritical = findings.some((f) => f.severity === "CRITICAL");
        const hasHigh = findings.some((f) => f.severity === "HIGH");
        const decision = decide(findings);
        expect(decision === "BLOCK").toBe(hasCritical);
        expect(decision === "REVIEW").toBe(!hasCritical && hasHigh);
        expect(decision === "PASS").toBe(findings.length === 0);
      }),
    );
  });

  it("is PASS for an empty list", () => {
    expect(decide([])).toBe("PASS");
  });
});

describe("findingId", () => {
  const parts = { ruleId: "AST_MISSING_EXPORT", file: "src/a.ts", line: 3, discriminator: "foo" };

  it("is 16 lowercase hex characters and stable", () => {
    expect(findingId(parts)).toMatch(/^[0-9a-f]{16}$/);
    expect(findingId(parts)).toBe(findingId({ ...parts }));
  });

  it("changes when any part changes", () => {
    const id = findingId(parts);
    expect(findingId({ ...parts, ruleId: "AST_CALL_ARITY_MISMATCH" })).not.toBe(id);
    expect(findingId({ ...parts, file: "src/b.ts" })).not.toBe(id);
    expect(findingId({ ...parts, line: 4 })).not.toBe(id);
    expect(findingId({ ...parts, discriminator: "bar" })).not.toBe(id);
  });

  it("does not collide when a field boundary moves", () => {
    expect(findingId({ ruleId: "A", file: "bc", line: 1 })).not.toBe(findingId({ ruleId: "Ab", file: "c", line: 1 }));
  });

  it("produces IDs accepted by the contracts", () => {
    const candidate = {
      id: findingId(parts),
      ruleId: parts.ruleId,
      category: "blast-radius",
      severity: "CRITICAL",
      title: "t",
      file: parts.file,
      line: parts.line,
    };
    expect(CandidateFindingSchema.safeParse(candidate).success).toBe(true);
  });
});

describe("deterministicSummary", () => {
  const kpis: Kpis = { blastRadiusFiles: 12, estMonthlyDeltaUsd: 1234.5, criticalRisks: 1, noiseFiltered: 4 };
  const finding = (over: Partial<Finding>): Finding => ({
    id: "0000000000000001",
    ruleId: "COST_NAT_GATEWAY",
    category: "cost",
    severity: "HIGH",
    title: "t",
    file: "infra/stack.ts",
    line: 10,
    fix: { instruction: "fix", source: "rule" },
    ...over,
  });

  it("states a clean PASS", () => {
    expect(deterministicSummary({ ...kpis, estMonthlyDeltaUsd: 0, noiseFiltered: 0, blastRadiusFiles: 1 }, [])).toBe(
      "PASS: no high or critical findings. Blast radius: 1 file. Est. AWS delta: $0.00/mo. Noise filtered: 0.",
    );
  });

  it("states the verdict, counts, categories, KPIs, and the top findings", () => {
    const summary = deterministicSummary(kpis, [
      finding({ severity: "CRITICAL", category: "security", ruleId: "SEC_OPEN_INGRESS", file: "a.ts", line: 3 }),
      finding({}),
    ]);
    expect(summary).toBe(
      "BLOCK: 2 findings (1 critical, 1 high) in cost: 1, security: 1. " +
        "Blast radius: 12 files. Est. AWS delta: +$1,234.50/mo. Noise filtered: 4. " +
        "Top findings: a.ts:3 SEC_OPEN_INGRESS; infra/stack.ts:10 COST_NAT_GATEWAY.",
    );
  });

  it("is deterministic and never exceeds 1200 characters", () => {
    fc.assert(
      fc.property(fc.array(gatedFindingArb, { maxLength: 50 }), fc.double({ min: -1e9, max: 1e9, noNaN: true }), (findings, delta) => {
        const k = { ...kpis, estMonthlyDeltaUsd: delta };
        const a = deterministicSummary(k, findings);
        expect(deterministicSummary(k, findings)).toBe(a);
        expect(a.length).toBeLessThanOrEqual(1200);
      }),
    );
  });
});

describe("formatUsd", () => {
  it.each([
    [0, "$0.00"],
    [32.85, "+$32.85"],
    [-1200, "-$1,200.00"],
    [1234567.891, "+$1,234,567.89"],
    [0.004, "$0.00"],
    [-0.004, "$0.00"],
  ])("formats %d as %s", (amount, expected) => {
    expect(formatUsd(amount)).toBe(expected);
  });
});
