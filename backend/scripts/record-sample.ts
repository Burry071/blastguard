/**
 * Records a real scan of a public pull request, for the dashboard's sample chips.
 *
 *   GITHUB_TOKEN=<optional> npx tsx backend/scripts/record-sample.ts <pr-url> <out.json>
 *
 * It runs the same `runScan` the API runs, against GitHub, with the API's own limits and time budget, so a
 * recorded result is what the deployed API would return for that commit, except for the summary: Bedrock is not
 * called (no AWS account is involved in recording), so the summary is the deterministic one, and the pipeline
 * record marks the Bedrock step skipped.
 *
 * The token, when given, only raises GitHub's rate limit. It is read from the environment and never written out.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { SummarizerError, type Summarizer } from "../src/bedrock/summarize.js";
import { loadConfig } from "../src/config.js";
import { ScanResultSchema } from "../src/contracts.js";
import { createGithubClient } from "../src/github/client.js";
import { runScan } from "../src/pipeline/run-scan.js";
import { parsePrUrl } from "../src/pr-url.js";
import { createMemoryScanStore } from "../src/store/memory.js";

const [url, out] = process.argv.slice(2);
if (url === undefined || out === undefined) {
  console.error("usage: record-sample.ts <https://github.com/owner/repo/pull/N> <out.json>");
  process.exit(2);
}
const ref = parsePrUrl(url);
if (ref === null) {
  console.error(`not a pull request URL: ${url}`);
  process.exit(2);
}

// The analyze function's own budget, so a sample that records also scans within the deployed limits.
const { scanBudgetMs } = loadConfig({ TABLE_NAME: "recording" });
const token = process.env["GITHUB_TOKEN"] || undefined;
const notConfigured: Summarizer = async () => {
  throw new SummarizerError("model_error", "Bedrock is not called when recording");
};

const started = Date.now();
const { result, timings } = await runScan(
  { ref, source: "api", allowPrivate: false, budgetMs: scanBudgetMs },
  { github: createGithubClient({ getToken: async () => token }), store: createMemoryScanStore(), summarizer: notConfigured, now: Date.now, newId: randomUUID },
);
// The stub above makes runScan record a Bedrock failure. Bedrock was never asked, so the record says it was skipped.
const stages = result.pipeline?.stages.map((stage) =>
  stage.id === "bedrock" && stage.status === "fallback" ? { id: stage.id, status: "skipped" as const, ms: 0, detail: "not called for recorded samples" } : stage,
);
const checked = ScanResultSchema.parse(stages === undefined ? result : { ...result, pipeline: { stages } });
writeFileSync(out, `${JSON.stringify(checked, null, 2)}\n`);

const total = Date.now() - started;
const rules = checked.findings.map((f) => `${f.severity[0]}:${f.ruleId}`).join(" ");
console.error(
  [
    `${checked.pr.owner}/${checked.pr.repo}#${checked.pr.number} @ ${checked.pr.headSha.slice(0, 7)}  ${checked.verdict.decision}  ${total} ms of ${scanBudgetMs}`,
    `  kpis     ${JSON.stringify(checked.kpis)}`,
    `  blast    ${checked.blastRadius.totalChangedFiles} changed, ${checked.blastRadius.totalImpacted} impacted`,
    `  findings ${checked.findings.length}  ${rules}`,
    `  limits   ${JSON.stringify(checked.limits)}`,
    `  stages   ${JSON.stringify(timings)}`,
    `  wrote    ${out} (${Buffer.byteLength(JSON.stringify(checked))} bytes)`,
  ].join("\n"),
);
