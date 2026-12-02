/** Valid gated findings and KPIs for tests that do not care how the engines produced them. */
import type { ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";
import type { Finding, Kpis, PrRef } from "../../src/contracts.js";

export function finding(over: Partial<Finding> = {}): Finding {
  return {
    id: "0000000000000001",
    ruleId: "AST_MISSING_EXPORT",
    category: "blast-radius",
    severity: "CRITICAL",
    title: "src/lib/money.ts does not export parseMoney",
    file: "src/users/statement.ts",
    line: 1,
    evidence: 'import { formatMoney, parseMoney } from "../lib/money.js";',
    fix: { instruction: "Restore or re-export parseMoney in src/lib/money.ts, or update the import.", source: "rule" },
    ...over,
  };
}

/** `count` distinct findings, CRITICAL first, with sequential IDs. */
export function findings(count: number, severity: Finding["severity"] = "HIGH"): Finding[] {
  return Array.from({ length: count }, (_, i) =>
    finding({ id: (i + 1).toString(16).padStart(16, "0"), severity, file: `src/f${i}.ts`, line: i + 1 }),
  );
}

export const KPIS: Kpis = { blastRadiusFiles: 12, estMonthlyDeltaUsd: 65.7, criticalRisks: 1, noiseFiltered: 3 };

export const PR: Pick<PrRef, "owner" | "repo" | "number" | "title"> = { owner: "acme", repo: "shop", number: 42, title: "Add NAT gateways" };

/** A Converse reply holding the given text blocks. */
export function reply(text: string | string[], stopReason: "end_turn" | "max_tokens" = "end_turn"): ConverseCommandOutput {
  const blocks = (Array.isArray(text) ? text : [text]).map((t) => ({ text: t }));
  return { output: { message: { role: "assistant", content: blocks } }, stopReason, usage: undefined, metrics: undefined, $metadata: {} } as ConverseCommandOutput;
}
