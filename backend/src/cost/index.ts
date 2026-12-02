/**
 * Deterministic AWS cost and security analysis of a PR's changed CDK (TypeScript) and Terraform files.
 * Pure: no I/O, clock, or randomness. The same input gives the same output in the same order, whatever
 * order the files arrive in. Prices come from the static, dated table in `pricing.ts`.
 */
import { compareStrings, uniqueSortedFindings } from "../compare.js";
import type { CandidateFinding } from "../contracts.js";
import { analyzeIacFile, isIacPath, type ChangedIacFile, type ResourceDelta } from "./rules.js";

export type { ChangedIacFile, ResourceDelta } from "./rules.js";
export { PRICES_AS_OF } from "./pricing.js";

export interface AnalyzeCostInput {
  /** Changed CDK TypeScript and Terraform files. Other files are ignored. */
  readonly changedIacFiles: readonly ChangedIacFile[];
}

export interface CostAnalysis {
  /** Candidates before the confidence gate, deduplicated and sorted. */
  readonly candidates: CandidateFinding[];
  /**
   * Sum of every per-resource monthly delta in USD, including resources whose finding is dropped
   * by the gate. May be negative.
   */
  readonly estMonthlyDeltaUsd: number;
  /** The per-resource deltas the total is made of, sorted by file, kind, and ID. */
  readonly deltas: ResourceDelta[];
}

export function analyzeCost({ changedIacFiles }: AnalyzeCostInput): CostAnalysis {
  const files = [...changedIacFiles].filter((file) => isIacPath(file.path)).sort((a, b) => compareStrings(a.path, b.path));

  const candidates: CandidateFinding[] = [];
  const deltas: ResourceDelta[] = [];
  for (const file of files) {
    const analysis = analyzeIacFile(file);
    candidates.push(...analysis.candidates);
    deltas.push(...analysis.deltas);
  }

  deltas.sort(
    (a, b) =>
      compareStrings(a.file, b.file) ||
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.id ?? "", b.id ?? "") ||
      a.deltaCents - b.deltaCents,
  );
  // Whole cents are summed as integers, so the total is exact and does not depend on order.
  const totalCents = deltas.reduce((sum, delta) => sum + delta.deltaCents, 0);

  return { candidates: uniqueSortedFindings(candidates), estMonthlyDeltaUsd: totalCents / 100, deltas };
}
