/**
 * Locale-independent ordering helpers. `localeCompare` depends on the runtime's ICU data, so it must
 * never be used to order analysis output (Requirement C4: same input, same order).
 */
import type { CandidateFinding, Severity } from "./contracts.js";

/** Orders strings by UTF-16 code unit. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Orders numbers ascending. Callers never pass `NaN`. */
export function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const SEVERITY_RANK: Record<Severity, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

/** Severity (CRITICAL first), category, file, line, rule ID, then ID as a final tie-break. */
export function compareFindings(a: CandidateFinding, b: CandidateFinding): number {
  return (
    compareNumbers(SEVERITY_RANK[a.severity], SEVERITY_RANK[b.severity]) ||
    compareStrings(a.category, b.category) ||
    compareStrings(a.file, b.file) ||
    compareNumbers(a.line, b.line) ||
    compareStrings(a.ruleId, b.ruleId) ||
    compareStrings(a.id, b.id)
  );
}

/** Keeps the first candidate of each ID, then sorts. Engines call this so output never holds duplicates. */
export function uniqueSortedFindings(candidates: readonly CandidateFinding[]): CandidateFinding[] {
  const byId = new Map<string, CandidateFinding>();
  for (const candidate of candidates) if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
  return [...byId.values()].sort(compareFindings);
}
