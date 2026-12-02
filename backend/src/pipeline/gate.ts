/**
 * Confidence gate (architecture.md, section 3). A candidate is emitted only when it is HIGH or
 * CRITICAL, has a repo-relative file and a 1-based line, and carries a concrete fix. Every other
 * candidate is dropped and counted as `noiseFiltered`. Pure and deterministic.
 */
import { compareFindings } from "../compare.js";
import type { CandidateFinding, Finding } from "../contracts.js";
import { LIMITS } from "../limits.js";

export { compareFindings };

export interface GateResult {
  /** Gated findings: sorted, then capped at `LIMITS.maxFindings`. */
  readonly findings: Finding[];
  /** Candidates dropped because they failed the gate. */
  readonly noiseFiltered: number;
  /** Gated findings removed by the cap. */
  readonly cappedOut: number;
  /** True when the cap removed at least one gated finding. */
  readonly truncated: boolean;
  /** Gated CRITICAL findings, counted before the cap (the `Critical Risks` KPI). */
  readonly criticalRisks: number;
}

export function isGated(candidate: CandidateFinding): candidate is Finding {
  return (
    (candidate.severity === "HIGH" || candidate.severity === "CRITICAL") &&
    candidate.file.length > 0 &&
    Number.isInteger(candidate.line) &&
    candidate.line >= 1 &&
    candidate.fix !== undefined &&
    candidate.fix.instruction.length > 0
  );
}

export function applyGate(candidates: readonly CandidateFinding[]): GateResult {
  const gated = candidates.filter(isGated).sort(compareFindings);
  const findings = gated.slice(0, LIMITS.maxFindings);
  return {
    findings,
    noiseFiltered: candidates.length - gated.length,
    cappedOut: gated.length - findings.length,
    truncated: gated.length > findings.length,
    criticalRisks: gated.filter((f) => f.severity === "CRITICAL").length,
  };
}
