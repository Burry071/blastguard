/**
 * The scan pipeline (architecture.md, section 1). Fetch, cache check, AST, cost, confidence gate, KPIs,
 * verdict, Bedrock (only when a finding passed the gate), store.
 *
 * Every dependency arrives through `deps`, so the whole pipeline runs in tests with fakes and no network.
 * The deterministic stages always run before Bedrock, and Bedrock can change nothing but prose.
 */
import { analyzeAst } from "../ast/index.js";
import { isTypeScriptSource } from "../ast/resolve.js";
import { compareStrings } from "../compare.js";
import { RULESET_VERSION, type CandidateFinding, type Kpis, type PipelineStage, type ScanResult } from "../contracts.js";
import { analyzeCost, type ChangedIacFile } from "../cost/index.js";
import { importsCdk } from "../cost/cdk.js";
import { isIacPath } from "../cost/rules.js";
import { AppError, isAppError } from "../errors.js";
import type { GithubPort } from "../github/client.js";
import { LIMITS } from "../limits.js";
import type { PrCoordinates } from "../pr-url.js";
import type { ChangedFile } from "../snapshot.js";
import { deterministicSynthesis, synthesize, type FailureKind, type Summarizer } from "../bedrock/summarize.js";
import type { ScanStore } from "../store/scans.js";
import { applyGate } from "./gate.js";

/** Bedrock is skipped, not raced, when less than this remains: its own timeout plus room to store the result. */
const BEDROCK_HEADROOM_MS = LIMITS.bedrockTimeoutMs + 2_000;
/** Base-version fetches in flight at once. */
const BASE_FETCH_CONCURRENCY = 8;
/** Removed TypeScript files whose base version is read to find out whether they were CDK stacks. */
const MAX_REMOVED_TS_PROBES = 10;

export interface RunScanInput {
  readonly ref: PrCoordinates;
  readonly source: "api" | "webhook";
  /** True only for the comment worker. The public API always passes false. */
  readonly allowPrivate: boolean;
  /** The scan's time budget in milliseconds. */
  readonly budgetMs: number;
}

export interface RunScanDeps {
  readonly github: GithubPort;
  readonly store: ScanStore;
  readonly summarizer: Summarizer;
  /** Epoch milliseconds. */
  readonly now: () => number;
  /** A fresh UUID for each new scan. */
  readonly newId: () => string;
}

export interface RunScanOutput {
  /** The stored scan, which is what the caller returns. */
  readonly result: ScanResult;
  /** True when the scan came from the head-SHA cache and no analysis ran. */
  readonly cached: boolean;
  /** Set when Bedrock was skipped or failed, for the log. */
  readonly bedrock?: FailureKind | "skipped" | "not_needed";
  /** Stage timings in milliseconds, for the log. Never contains source text. */
  readonly timings: Readonly<Record<string, number>>;
}

function describeReasons(reasons: readonly string[]): string | undefined {
  return reasons.length === 0 ? undefined : reasons.join("; ");
}

/** Runs `work` over `items` with at most `limit` in flight, keeping the results in the order of `items`. */
async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await work(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runScan(input: RunScanInput, deps: RunScanDeps): Promise<RunScanOutput> {
  const startedAt = deps.now();
  const deadline = startedAt + input.budgetMs;
  const timings: Record<string, number> = {};
  const signal = AbortSignal.timeout(input.budgetMs);

  const timeout = (): AppError => new AppError("SCAN_TIMEOUT", "The scan ran out of time before the analysis finished.");
  const checkBudget = (): void => {
    if (deps.now() >= deadline) throw timeout();
  };
  /** Runs a stage, records how long it took, and reports a stage that died on the budget as `SCAN_TIMEOUT`. */
  async function stage<T>(name: string, work: () => Promise<T> | T): Promise<T> {
    const before = deps.now();
    try {
      checkBudget();
      return await work();
    } catch (cause) {
      if (isAppError(cause) && cause.code === "GITHUB_UNAVAILABLE" && (signal.aborted || deps.now() >= deadline)) throw timeout();
      throw cause;
    } finally {
      timings[name] = deps.now() - before;
    }
  }

  // 1. The pull request. A private repository is refused before anything is read from the cache or analyzed,
  //    so the public API can never return, or even look up, a private scan.
  const pull = await stage("pull", () => deps.github.getPullRequest(input.ref, signal));
  if (pull.isPrivate && !input.allowPrivate) {
    throw new AppError("PR_NOT_FOUND", "The pull request was not found, or its repository is not public.");
  }
  const { pr } = pull;
  const visibility = pull.isPrivate ? "private" : "public";

  // 2. The head-SHA cache.
  const cached = await stage("cache", () => deps.store.get(pr, pr.headSha));
  if (cached !== undefined) return { result: cached, cached: true, bedrock: "not_needed", timings };

  // 3. Changed files, and the head commit's sources.
  const listing = await stage("files", () => deps.github.listChangedFiles(input.ref, signal));
  const changedPaths = new Set(listing.files.filter((f) => f.status !== "removed").map((f) => f.path));
  const sources = await stage("sources", () => deps.github.downloadSources(input.ref, pr.headSha, changedPaths, signal));
  const headText = new Map(sources.files.map((file) => [file.path, file.text]));

  const reasons: string[] = [];
  if (listing.truncated) reasons.push(`GitHub lists at most ${LIMITS.maxChangedFiles.toLocaleString("en-US")} changed files`);
  reasons.push(...sources.reasons);

  // 4. Cost: the changed CDK and Terraform files, each with its head text and its base text.
  const iac = await stage("base", () => collectIacFiles(listing.files, headText, pr.baseSha, input, deps, signal, reasons));

  // 5. The deterministic engines.
  const analysis = await stage("analysis", () => {
    const astStarted = deps.now();
    const ast = analyzeAst({ files: sources.files, changes: listing.files });
    const costStarted = deps.now();
    const cost = analyzeCost({ changedIacFiles: iac });
    return { ast, cost, astMs: costStarted - astStarted, costMs: deps.now() - costStarted };
  });

  // 6. The confidence gate, KPIs, and the deterministic verdict.
  const candidates: CandidateFinding[] = [...analysis.ast.candidates, ...analysis.cost.candidates];
  const gate = applyGate(candidates);
  if (gate.truncated) reasons.push(`more than ${LIMITS.maxFindings} findings: the ${gate.cappedOut} least severe are not listed`);

  const blast = analysis.ast.blastRadius;
  const kpis: Kpis = {
    blastRadiusFiles: blast.totalChangedFiles + blast.totalImpacted,
    estMonthlyDeltaUsd: analysis.cost.estMonthlyDeltaUsd,
    criticalRisks: gate.criticalRisks,
    noiseFiltered: gate.noiseFiltered,
  };

  // 7. Bedrock, only when a finding passed the gate and there is time for it. It cannot fail the scan.
  checkBudget();
  let bedrock: RunScanOutput["bedrock"];
  let synthesis;
  let bedrockStage: PipelineStage;
  if (gate.findings.length === 0) {
    synthesis = deterministicSynthesis(kpis, gate.findings);
    bedrock = "not_needed";
    bedrockStage = { id: "bedrock", status: "skipped", ms: 0, detail: "no high or critical findings" };
  } else if (deadline - deps.now() < BEDROCK_HEADROOM_MS) {
    synthesis = deterministicSynthesis(kpis, gate.findings);
    bedrock = "skipped";
    bedrockStage = { id: "bedrock", status: "skipped", ms: 0, detail: "not enough time left in the scan budget" };
  } else {
    synthesis = await stage("bedrock", () => synthesize({ summarizer: deps.summarizer, pr, kpis, findings: gate.findings }));
    bedrock = synthesis.failure;
    const ms = timings["bedrock"] ?? 0;
    bedrockStage = synthesis.failure === undefined ? { id: "bedrock", status: "done", ms } : { id: "bedrock", status: "fallback", ms, detail: synthesis.failure };
  }

  // What each step of the pipeline did and how long it took, for the dashboard's stepper. Fetching covers the
  // pull request, the cache check, the file list, the archive, and the base versions of infrastructure files.
  const fetchMs = ["pull", "cache", "files", "sources", "base"].reduce((sum, name) => sum + (timings[name] ?? 0), 0);
  const stages: PipelineStage[] = [
    { id: "fetch", status: "done", ms: fetchMs },
    blast.totalChangedFiles === 0
      ? { id: "ast", status: "skipped", ms: analysis.astMs, detail: "no TypeScript files changed" }
      : { id: "ast", status: "done", ms: analysis.astMs },
    iac.length === 0
      ? { id: "cost", status: "skipped", ms: analysis.costMs, detail: "no CDK or Terraform files changed" }
      : { id: "cost", status: "done", ms: analysis.costMs },
    bedrockStage,
  ];

  // 8. Assemble and store. `put` fits the result to the size budget and returns what is stored, which may be
  //    an earlier scan of this commit if another worker finished first.
  const scan: ScanResult = {
    scanId: deps.newId(),
    createdAt: new Date(deps.now()).toISOString(),
    source: input.source,
    rulesetVersion: RULESET_VERSION,
    pr,
    kpis,
    blastRadius: blast,
    findings: synthesis.findings,
    verdict: synthesis.verdict,
    limits: { truncated: reasons.length > 0, ...(describeReasons(reasons) === undefined ? {} : { reason: describeReasons(reasons) as string }) },
    pipeline: { stages },
  };
  const result = await stage("store", () => deps.store.put(scan, visibility));
  return { result, cached: false, ...(bedrock === undefined ? {} : { bedrock }), timings };
}

/**
 * The changed CDK and Terraform files with their head and base text.
 *
 * A file whose head text is missing from the archive (the archive limits cut it) is left out entirely: passing
 * it as "no head text" would tell the cost engine the file was deleted. Only a file the PR really removed has
 * no head text.
 *
 * At most `LIMITS.maxBaseIacFiles` base versions are fetched. Files that are certainly infrastructure (Terraform,
 * and TypeScript that imports aws-cdk-lib at head) come first; past the cap they are left out of the cost
 * estimate, and the result says so. A removed TypeScript file might have been a CDK stack, which only its base
 * version can show, so removed TypeScript files are probed with whatever room is left, at most
 * `MAX_REMOVED_TS_PROBES`. A PR that deletes a thousand ordinary files therefore costs ten requests, not a thousand.
 */
async function collectIacFiles(
  files: readonly ChangedFile[],
  headText: ReadonlyMap<string, string>,
  baseSha: string,
  input: RunScanInput,
  deps: RunScanDeps,
  signal: AbortSignal,
  reasons: string[],
): Promise<ChangedIacFile[]> {
  const candidates = [...files]
    .filter((file) => isIacPath(file.path) || (file.previousPath !== undefined && isIacPath(file.previousPath)))
    .sort((a, b) => compareStrings(a.path, b.path));

  const known: ChangedFile[] = [];
  const probes: ChangedFile[] = [];
  const missingHead: string[] = [];
  for (const file of candidates) {
    if (file.status === "removed") {
      (isTypeScriptSource(file.path) ? probes : known).push(file);
      continue;
    }
    const text = headText.get(file.path);
    if (text === undefined) {
      missingHead.push(file.path);
      continue;
    }
    // A TypeScript file is only infrastructure when it imports aws-cdk-lib; the check is on its head text.
    if (isTypeScriptSource(file.path) && !importsCdk(text)) continue;
    known.push(file);
  }
  if (missingHead.length > 0) {
    const one = missingHead.length === 1;
    reasons.push(`${missingHead.length} changed infrastructure file${one ? " was" : "s were"} not in the archive and ${one ? "is" : "are"} left out of the cost estimate`);
  }

  // A brand-new file has no base version. Everything else needs one to be priced.
  const needBase = known.filter((file) => file.status !== "added");
  const priced = needBase.slice(0, LIMITS.maxBaseIacFiles);
  if (needBase.length > priced.length) {
    reasons.push(`only the first ${LIMITS.maxBaseIacFiles} of ${needBase.length} changed infrastructure files were priced`);
  }
  const probed = probes.slice(0, Math.max(0, Math.min(MAX_REMOVED_TS_PROBES, LIMITS.maxBaseIacFiles - priced.length)));

  const baseTexts = new Map<string, string | undefined>();
  await mapLimited([...priced, ...probed], BASE_FETCH_CONCURRENCY, async (file) => {
    baseTexts.set(file.path, await deps.github.getFileAtRef(input.ref, file.previousPath ?? file.path, baseSha, signal));
  });

  const pricedPaths = new Set(priced.map((file) => file.path));
  const out: ChangedIacFile[] = [];
  const add = (file: ChangedFile, baseText: string | undefined): void => {
    out.push({
      path: file.path,
      ...(file.previousPath === undefined ? {} : { previousPath: file.previousPath }),
      status: file.status,
      headText: file.status === "removed" ? undefined : headText.get(file.path),
      baseText,
      changed: file.changed,
    });
  };

  for (const file of known) {
    if (file.status === "added") add(file, undefined);
    else if (pricedPaths.has(file.path)) add(file, baseTexts.get(file.path));
  }
  for (const file of probed) {
    const baseText = baseTexts.get(file.path);
    if (baseText !== undefined && importsCdk(baseText)) add(file, baseText); // it was a CDK stack
  }
  return out.sort((a, b) => compareStrings(a.path, b.path));
}