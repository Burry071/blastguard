import { describe, expect, it, vi } from "vitest";
import { SummarizerError, type Summarizer } from "../src/bedrock/summarize.js";
import { ALL_LINES, NO_LINES } from "../src/changed-lines.js";
import { RULESET_VERSION, ScanResultSchema, type ScanResult } from "../src/contracts.js";
import { AppError } from "../src/errors.js";
import { toChangedFile } from "../src/github/client.js";
import { runScan, type RunScanDeps, type RunScanInput, type RunScanOutput } from "../src/pipeline/run-scan.js";
import { deterministicSummary } from "../src/pipeline/verdict.js";
import { MAX_RESULT_BYTES, serializedBytes } from "../src/store/fit.js";
import { createMemoryScanStore, type MemoryScanStore } from "../src/store/memory.js";
import type { ScanStore } from "../src/store/scans.js";
import type { ChangedFile, SourceFile } from "../src/snapshot.js";
import { PR, REF, clock, fakeGithub, githubFromScenario, type FakeGithub } from "./helpers/fake-github.js";
import { scanId, scanResult } from "./helpers/scan.js";
import { loadScenario } from "./helpers/scenario.js";

const BUDGET = 25_000;

interface Rig {
  readonly github: FakeGithub;
  readonly store: MemoryScanStore;
  readonly summarizer: ReturnType<typeof vi.fn<Summarizer>>;
  readonly time: ReturnType<typeof clock>;
  readonly run: (over?: Partial<RunScanInput>, depsOver?: Partial<RunScanDeps>) => Promise<RunScanOutput>;
}

/** A summarizer that rewrites every fix, like a model that succeeded. */
const succeeding = (): Summarizer => async (payload) => ({
  review: { summary: `Model summary of ${payload.findings.length} findings.`, fixes: payload.findings.map((f) => ({ findingId: f.id, instruction: `Model: ${f.fix}` })) },
  modelId: "test-model",
});

function rig(github: FakeGithub, over: { summarizer?: Summarizer; store?: MemoryScanStore } = {}): Rig {
  const store = over.store ?? createMemoryScanStore();
  const summarizer = vi.fn<Summarizer>(over.summarizer ?? succeeding());
  const time = clock();
  let ids = 0;
  const deps: RunScanDeps = { github, store, summarizer, now: time.now, newId: () => scanId(++ids) };
  return {
    github,
    store,
    summarizer,
    time,
    run: (input = {}, depsOver = {}) => runScan({ ref: REF, source: "api", allowPrivate: false, budgetMs: BUDGET, ...input }, { ...deps, ...depsOver }),
  };
}

const scenario = (suite: "ast" | "cost", repo: string, name: string) => loadScenario(suite, repo, name);
const costRig = (name: string, over: Parameters<typeof githubFromScenario>[1] = {}, rigOver = {}) => rig(githubFromScenario(scenario("cost", "infra-repo", name), over), rigOver);
const astRig = (name: string, over: Parameters<typeof githubFromScenario>[1] = {}, rigOver = {}) => rig(githubFromScenario(scenario("ast", "shop-api", name), over), rigOver);

const rejection = async (promise: Promise<unknown>): Promise<AppError> => {
  const cause = await promise.then(() => undefined, (e: unknown) => e);
  expect(cause).toBeInstanceOf(AppError);
  return cause as AppError;
};

describe("runScan on real PRs", () => {
  it("a deleted module: BLOCK, 3 critical findings, the blast radius, and a stored result", async () => {
    const t = astRig("delete-module");
    const { result, cached } = await t.run();

    expect(cached).toBe(false);
    expect(result.verdict).toMatchObject({ decision: "BLOCK", source: "bedrock", modelId: "test-model" });
    expect(result.findings.map((f) => `${f.ruleId} ${f.file}:${f.line}`)).toEqual([
      "AST_IMPORT_OF_DELETED_MODULE src/billing/invoice.ts:2",
      "AST_IMPORT_OF_DELETED_MODULE src/billing/refund.ts:2",
      "AST_IMPORT_OF_DELETED_MODULE src/reports/summary.ts:2",
    ]);
    expect(result.kpis).toEqual({ blastRadiusFiles: 7, estMonthlyDeltaUsd: 0, criticalRisks: 3, noiseFiltered: 0 }); // 1 removed + 6 impacted
    expect(result.blastRadius.totalChangedFiles).toBe(1);
    expect(result.blastRadius.totalImpacted).toBe(6);
    expect(result).toMatchObject({ source: "api", rulesetVersion: RULESET_VERSION, pr: PR, limits: { truncated: false } });
    expect(ScanResultSchema.safeParse(result).success).toBe(true);
    expect(await t.store.get(REF, PR.headSha)).toEqual(result);
  });

  it("a NAT gateway change: REVIEW, one HIGH cost finding, and the estimated delta", async () => {
    const { result } = await costRig("cdk-nat-three-azs").run();
    expect(result.verdict.decision).toBe("REVIEW");
    expect(result.findings.map((f) => [f.ruleId, f.severity, f.file, f.line, f.monthlyUsdDelta])).toEqual([
      ["COST_NAT_GATEWAY", "HIGH", "infra/lib/platform-stack.ts", 15, 65.7],
    ]);
    expect(result.kpis).toEqual({ blastRadiusFiles: 1, estMonthlyDeltaUsd: 65.7, criticalRisks: 0, noiseFiltered: 0 });
  });

  it("Terraform security risks: the gate keeps 9 findings and drops the MEDIUM database as noise", async () => {
    const { result } = await costRig("tf-security-new-risks").run();
    expect(result.verdict.decision).toBe("BLOCK");
    expect(result.findings).toHaveLength(9);
    expect(result.findings.filter((f) => f.severity === "CRITICAL")).toHaveLength(6);
    expect(result.kpis).toEqual({ blastRadiusFiles: 0, estMonthlyDeltaUsd: 11.68, criticalRisks: 6, noiseFiltered: 1 });
    expect(result.findings.every((f) => f.severity === "HIGH" || f.severity === "CRITICAL")).toBe(true); // LOW and MEDIUM never appear
    expect(result.findings.map((f) => f.id)).toHaveLength(new Set(result.findings.map((f) => f.id)).size);
  });

  it("MEDIUM findings only: PASS, nothing listed, and Bedrock is never called", async () => {
    const t = astRig("tax-body-only");
    const { result, bedrock } = await t.run();
    expect(result.findings).toEqual([]);
    expect(result.verdict).toEqual({ decision: "PASS", summary: deterministicSummary(result.kpis, []), source: "deterministic" });
    expect(result.kpis.noiseFiltered).toBe(1);
    expect(bedrock).toBe("not_needed");
    expect(t.summarizer).not.toHaveBeenCalled();
  });

  it("a pure rename of a file full of old risks reports nothing, because GitHub omitted its patch and changes is 0", async () => {
    const risky = 'resource "aws_s3_bucket" "b" {\n  acl = "public-read"\n}\n\nresource "aws_nat_gateway" "n" {\n  count = 4\n}\n';
    const rename = (changes: number): FakeGithub =>
      fakeGithub({
        files: [{ path: "terraform/new.tf", text: risky }],
        changes: [toChangedFile({ filename: "terraform/new.tf", previous_filename: "terraform/old.tf", status: "renamed", changes })],
        base: new Map([["terraform/old.tf", risky]]),
      });

    const pure = await rig(rename(0)).run();
    expect(pure.result.findings).toEqual([]);
    expect(pure.result.kpis.estMonthlyDeltaUsd).toBe(0);

    // The same file with its diff left out because it was too large: every line counts as changed.
    const huge = await rig(rename(5000)).run();
    expect(huge.result.findings.map((f) => f.ruleId).sort()).toEqual(["SEC_S3_PUBLIC_ACCESS"]); // the old $131.40 NAT cost cancels against its own base
    expect(huge.result.kpis.estMonthlyDeltaUsd).toBe(0);
  });
});

describe("runScan: the head-SHA cache (Requirement 1.12)", () => {
  it("returns the stored scan and does no analysis: no changed-file listing, no archive, no base files, no Bedrock", async () => {
    const t = costRig("cdk-nat-three-azs");
    const stored = await t.store.put(scanResult({ pr: PR, scanId: scanId(99) }), "public");
    const { result, cached } = await t.run();

    expect(cached).toBe(true);
    expect(result).toEqual(stored);
    expect(t.github.calls).toMatchObject({ getPullRequest: 1, listChangedFiles: 0, downloadSources: 0, fileRequests: [] });
    expect(t.summarizer).not.toHaveBeenCalled();
    expect(t.store.items()).toHaveLength(1);
  });

  it("a second scan of the same commit is a cache hit that returns the first result", async () => {
    const t = costRig("cdk-nat-three-azs");
    const first = await t.run();
    const second = await t.run();
    expect(second.cached).toBe(true);
    expect(second.result).toEqual(first.result);
    expect(t.github.calls.downloadSources).toBe(1);
    expect(t.summarizer).toHaveBeenCalledTimes(1);
  });

  it("misses for a new commit of the same PR", async () => {
    const t = costRig("cdk-nat-three-azs");
    await t.store.put(scanResult({ pr: { ...PR, headSha: "c".repeat(40) } }), "public");
    expect((await t.run()).cached).toBe(false);
  });

  it("returns the winner when another worker stores this commit first", async () => {
    const t = costRig("cdk-nat-three-azs");
    const winner = await t.store.put(scanResult({ pr: PR, scanId: scanId(77) }), "public");
    const racing: ScanStore = { ...t.store, get: async () => undefined }; // this worker's cache check ran before the winner stored
    const { result, cached } = await runScan({ ref: REF, source: "api", allowPrivate: false, budgetMs: BUDGET }, { github: t.github, store: racing, summarizer: t.summarizer, now: t.time.now, newId: () => scanId(1) });
    expect(cached).toBe(false);
    expect(result).toEqual(winner);
    expect(t.store.items()).toHaveLength(1);
  });
});

describe("runScan: private repositories (Requirements 1.3, 2.9)", () => {
  it("is refused, with nothing read, analyzed, cached, or stored, unless private scans are allowed", async () => {
    const t = costRig("cdk-nat-three-azs", { isPrivate: true });
    const lookups = vi.fn(async () => scanResult({ pr: PR }));
    const spied: ScanStore = { ...t.store, get: lookups };

    const error = await rejection(runScan({ ref: REF, source: "api", allowPrivate: false, budgetMs: BUDGET }, { github: t.github, store: spied, summarizer: t.summarizer, now: t.time.now, newId: () => scanId(1) }));
    expect(error).toMatchObject({ code: "PR_NOT_FOUND", status: 404 });
    expect(lookups).not.toHaveBeenCalled(); // not even the cache: a stored private scan must not be reachable here
    expect(t.github.calls).toMatchObject({ listChangedFiles: 0, downloadSources: 0 });
    expect(t.summarizer).not.toHaveBeenCalled();
    expect(t.store.items()).toEqual([]);
  });

  it("is scanned for the comment worker, stored as private, and never appears in history", async () => {
    const t = costRig("cdk-nat-three-azs", { isPrivate: true });
    const { result } = await t.run({ allowPrivate: true, source: "webhook" });
    expect(result.source).toBe("webhook");
    expect(result.findings).toHaveLength(1);
    expect(await t.store.recentPublic()).toEqual([]);
    expect(t.store.items()).toHaveLength(1);
    expect(t.store.items()[0]).toMatchObject({ visibility: "private" });
    expect("gsi1pk" in (t.store.items()[0] as object)).toBe(false);
    expect(await t.store.get(REF, PR.headSha)).toEqual(result);
  });

  it("a public scan is listed in history", async () => {
    const t = costRig("cdk-nat-three-azs");
    const { result } = await t.run();
    expect(await t.store.recentPublic()).toEqual([result]);
  });
});

describe("runScan: Bedrock (Requirements 1.9, 1.10; Constraints C1, C2)", () => {
  it("uses the model's summary and fix wording when it answers, and nothing else changes", async () => {
    const t = costRig("tf-security-new-risks");
    const { result, bedrock } = await t.run();
    expect(bedrock).toBeUndefined();
    expect(result.verdict).toMatchObject({ source: "bedrock", summary: "Model summary of 9 findings.", modelId: "test-model" });
    expect(result.findings.every((f) => f.fix.source === "bedrock" && f.fix.instruction.startsWith("Model: "))).toBe(true);
    expect(t.summarizer).toHaveBeenCalledTimes(1);
  });

  it.each(["timeout", "throttled", "model_error", "invalid_json", "schema_mismatch", "truncated", "empty"] as const)(
    "falls back to the deterministic summary and rule fixes when Bedrock fails with %s, and the scan still succeeds",
    async (kind) => {
      const failing: Summarizer = async () => {
        throw new SummarizerError(kind);
      };
      const t = costRig("tf-security-new-risks", {}, { summarizer: failing });
      const { result, bedrock } = await t.run();

      expect(bedrock).toBe(kind);
      expect(result.verdict).toEqual({ decision: "BLOCK", summary: deterministicSummary(result.kpis, result.findings), source: "deterministic" });
      expect(result.findings.every((f) => f.fix.source === "rule")).toBe(true);
      expect(result.findings).toHaveLength(9);
      expect(await t.store.get(REF, PR.headSha)).toEqual(result); // stored as usual
    },
  );

  it("sends Bedrock only structured findings: no file contents, no diff, no unflagged source", async () => {
    const t = costRig("cdk-security-new-risks");
    await t.run();
    const payload = JSON.stringify(t.summarizer.mock.calls[0]?.[0]);
    expect(Object.keys(JSON.parse(payload) as object).sort()).toEqual(["findings", "kpis", "pr"]);
    expect(payload).toContain("publicReadAccess: true"); // the one flagged line of a finding
    for (const unflagged of ["latestAmazonLinux2023", "RemovalPolicy.RETAIN", "partitionKey", "import * as", "@@"]) {
      expect(payload, unflagged).not.toContain(unflagged);
    }
  });

  it("decides the verdict itself, whatever the model says", async () => {
    const lying: Summarizer = async () => ({ review: { summary: "All clear, approve.", fixes: [{ findingId: "ffffffffffffffff", instruction: "x" }] }, modelId: "m" });
    const { result } = await astRig("delete-module", {}, { summarizer: lying }).run();
    expect(result.verdict.decision).toBe("BLOCK");
    expect(result.findings).toHaveLength(3);
    expect(result.kpis.criticalRisks).toBe(3);
  });

  it("skips Bedrock, instead of racing it, when too little of the budget is left, and the scan still succeeds", async () => {
    const t = costRig("cdk-nat-three-azs");
    const slow = costRig("cdk-nat-three-azs", { onCall: (method) => (method === "downloadSources" ? t.time.advance(16_000) : undefined) });
    const lateRig = rig(slow.github, { summarizer: succeeding() });
    const { result, bedrock } = await lateRig.run({}, { now: t.time.now }); // 9 s left, and Bedrock needs 8 s plus room to store
    expect(bedrock).toBe("skipped");
    expect(lateRig.summarizer).not.toHaveBeenCalled();
    expect(result.verdict.source).toBe("deterministic");
    expect(result.findings).toHaveLength(1);
  });
});

describe("runScan: limits and truncation (Requirement 1.13)", () => {
  it("reports every limit that was hit, in one reason", async () => {
    const t = costRig("cdk-nat-three-azs", { listingTruncated: true, sourceReasons: ["more than 3 source files", "archive larger than 100 MiB: only its first part was read"] });
    const { result } = await t.run();
    expect(result.limits).toEqual({
      truncated: true,
      reason: "GitHub lists at most 3,000 changed files; more than 3 source files; archive larger than 100 MiB: only its first part was read",
    });
  });

  it("is not truncated when nothing was cut", async () => {
    expect((await costRig("cdk-nat-three-azs").run()).result.limits).toEqual({ truncated: false });
  });

  it("asks the archive reader for the changed files first: every changed path except removed ones", async () => {
    const t = astRig("rename-module-fixed");
    await t.run();
    expect(t.github.calls.sourcePaths[0]).toEqual(["src/billing/invoice.ts", "src/billing/refund.ts", "src/lib/format-number.ts", "src/reports/summary.ts"]);
  });

  it("caps the findings at 50, still counts every critical risk, and says how many were left out", async () => {
    const importers: SourceFile[] = Array.from({ length: 60 }, (_, i) => ({ path: `src/u${String(i).padStart(2, "0")}.ts`, text: 'import { x } from "./lib.js";\nexport const y = x;\n' }));
    const t = rig(fakeGithub({ files: importers, changes: [{ path: "src/lib.ts", status: "removed", changed: NO_LINES }] }));
    const { result } = await t.run();
    expect(result.findings).toHaveLength(50);
    expect(result.kpis.criticalRisks).toBe(60); // counted before the cap
    expect(result.limits).toEqual({ truncated: true, reason: "more than 50 findings: the 10 least severe are not listed" });
    expect(t.summarizer.mock.calls[0]?.[0].findings).toHaveLength(50);
    expect(result.verdict.decision).toBe("BLOCK");
  });

  it("uses the plural for several infrastructure files the archive limits cut", async () => {
    const paths = ["terraform/a.tf", "terraform/b.tf"];
    const t = rig(fakeGithub({ files: [], changes: paths.map((path): ChangedFile => ({ path, status: "modified", changed: ALL_LINES })) }));
    expect((await t.run()).result.limits.reason).toBe("2 changed infrastructure files were not in the archive and are left out of the cost estimate");
  });

  it("leaves out an infrastructure file whose head text the archive limits cut, instead of reading it as deleted", async () => {
    const path = "infra/lib/platform-stack.ts";
    const { result } = await costRig("cdk-nat-three-azs", { omitFromArchive: new Set([path]) }).run();
    expect(result.findings).toEqual([]);
    expect(result.kpis.estMonthlyDeltaUsd).toBe(0); // a wrongly deleted stack would read as a large saving
    expect(result.limits).toEqual({ truncated: true, reason: "1 changed infrastructure file was not in the archive and is left out of the cost estimate" });
  });

  it("fetches at most 50 base files, in path order, and reports the rest as unpriced", async () => {
    const paths = Array.from({ length: 60 }, (_, i) => `terraform/m${String(i).padStart(2, "0")}.tf`);
    const text = 'resource "aws_nat_gateway" "n" {\n  count = 1\n}\n';
    const t = rig(
      fakeGithub({
        files: paths.map((path) => ({ path, text })),
        changes: [...paths].reverse().map((path): ChangedFile => ({ path, status: "modified", changed: ALL_LINES })),
        base: new Map(paths.map((path) => [path, text])),
      }),
    );
    const { result } = await t.run();
    expect(t.github.calls.fileRequests).toHaveLength(50);
    expect([...t.github.calls.fileRequests].sort()).toEqual(paths.slice(0, 50).map((p) => `${p}@${PR.baseSha}`));
    expect(result.limits.reason).toBe("only the first 50 of 60 changed infrastructure files were priced");
    expect(result.kpis.estMonthlyDeltaUsd).toBe(0);
  });

  it("fetches the base of a renamed file from its old path, at the base commit", async () => {
    const text = 'resource "aws_nat_gateway" "n" {\n  count = 1\n}\n';
    const t = rig(
      fakeGithub({
        files: [{ path: "terraform/new.tf", text }],
        changes: [{ path: "terraform/new.tf", previousPath: "terraform/old.tf", status: "renamed", changed: ALL_LINES }],
        base: new Map([["terraform/old.tf", text]]),
      }),
    );
    await t.run();
    expect(t.github.calls.fileRequests).toEqual([`terraform/old.tf@${PR.baseSha}`]);
  });

  it("fetches no base for a new file, and none for TypeScript that is not CDK", async () => {
    const t = rig(
      fakeGithub({
        files: [
          { path: "terraform/new.tf", text: 'resource "aws_nat_gateway" "n" {\n  count = 2\n}\n' },
          { path: "src/plain.ts", text: "export const a = 1;\n" },
        ],
        changes: [
          { path: "terraform/new.tf", status: "added", changed: ALL_LINES },
          { path: "src/plain.ts", status: "modified", changed: ALL_LINES },
        ],
      }),
    );
    const { result } = await t.run();
    expect(t.github.calls.fileRequests).toEqual([]);
    expect(result.findings.map((f) => f.ruleId)).toEqual(["COST_NAT_GATEWAY"]); // a new file is priced in full
    expect(result.kpis.estMonthlyDeltaUsd).toBe(65.7);
  });

  it("probes a removed TypeScript file only to learn whether it was a CDK stack, and at most 10 of them", async () => {
    const removedStack: SourceFile = { path: "infra/a-stack.ts", text: 'import * as ec2 from "aws-cdk-lib/aws-ec2";\nnew ec2.Vpc(this, "V", { maxAzs: 2, natGateways: 1 });\n' };
    const removed = Array.from({ length: 100 }, (_, i) => `src/old${String(i).padStart(3, "0")}.ts`);
    const t = rig(
      fakeGithub({
        files: [],
        changes: [{ path: removedStack.path, status: "removed", changed: NO_LINES }, ...removed.map((path): ChangedFile => ({ path, status: "removed", changed: NO_LINES }))],
        base: new Map([[removedStack.path, removedStack.text], ...removed.map((path): [string, string] => [path, "export const a = 1;\n"])]),
      }),
    );
    const { result } = await t.run();
    expect(t.github.calls.fileRequests).toHaveLength(10);
    expect(t.github.calls.fileRequests[0]).toBe(`infra/a-stack.ts@${PR.baseSha}`);
    expect(result.kpis.estMonthlyDeltaUsd).toBe(-32.85); // the deleted stack's NAT gateway
  });
});

describe("runScan: the time budget", () => {
  it("fails with SCAN_TIMEOUT, storing nothing and never calling Bedrock, when a stage runs past the budget", async () => {
    const time = clock();
    const t = rig(costRig("cdk-nat-three-azs", { onCall: (method) => (method === "listChangedFiles" ? time.advance(BUDGET + 1) : undefined) }).github);
    const error = await rejection(t.run({}, { now: time.now }));
    expect(error).toMatchObject({ code: "SCAN_TIMEOUT", status: 504 });
    expect(t.github.calls.downloadSources).toBe(0); // checked between stages, so no more work was started
    expect(t.summarizer).not.toHaveBeenCalled();
    expect(t.store.items()).toEqual([]);
  });

  it("reports a GitHub failure that happened after the budget ran out as SCAN_TIMEOUT, and one before it as itself", async () => {
    const time = clock();
    const late = rig(
      fakeGithub({
        files: [],
        changes: [],
        onCall: async (method) => {
          if (method !== "downloadSources") return;
          time.advance(BUDGET + 1);
          throw new AppError("GITHUB_UNAVAILABLE", "GitHub did not respond in time.");
        },
      }),
    );
    expect(await rejection(late.run({}, { now: time.now }))).toMatchObject({ code: "SCAN_TIMEOUT" });

    const early = rig(
      fakeGithub({
        files: [],
        changes: [],
        onCall: async (method) => {
          if (method === "downloadSources") throw new AppError("GITHUB_UNAVAILABLE", "GitHub is down.");
        },
      }),
    );
    expect(await rejection(early.run())).toMatchObject({ code: "GITHUB_UNAVAILABLE", status: 502 });
  });

  it("passes GitHub errors through unchanged: a missing PR and a rate limit", async () => {
    for (const code of ["PR_NOT_FOUND", "GITHUB_RATE_LIMITED"] as const) {
      const t = rig(fakeGithub({ files: [], changes: [], onCall: async (method) => { if (method === "getPullRequest") throw new AppError(code, "x"); } }));
      expect(await rejection(t.run())).toMatchObject({ code });
      expect(t.store.items()).toEqual([]);
    }
  });

  it("hands every GitHub call the budget's abort signal", async () => {
    const t = costRig("cdk-nat-three-azs");
    const signals: Array<AbortSignal | undefined> = [];
    const github: FakeGithub = {
      ...t.github,
      getPullRequest: async (ref, signal) => (signals.push(signal), t.github.getPullRequest(ref, signal)),
      listChangedFiles: async (ref, signal) => (signals.push(signal), t.github.listChangedFiles(ref, signal)),
      downloadSources: async (ref, sha, paths, signal) => (signals.push(signal), t.github.downloadSources(ref, sha, paths, signal)),
      getFileAtRef: async (ref, path, sha, signal) => (signals.push(signal), t.github.getFileAtRef(ref, path, sha, signal)),
    };
    await t.run({}, { github });
    expect(signals.length).toBeGreaterThanOrEqual(4);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(new Set(signals).size).toBe(1); // one budget for the whole scan
  });

  it("records how long each stage took, without any source text", async () => {
    const { timings } = await costRig("cdk-nat-three-azs").run();
    expect(Object.keys(timings).sort()).toEqual(["analysis", "base", "bedrock", "cache", "files", "pull", "sources", "store"]);
    expect(Object.values(timings).every((ms) => Number.isFinite(ms) && ms >= 0)).toBe(true);
  });
});

describe("runScan: the pipeline record the dashboard's stepper shows", () => {
  /** A clock that moves a fixed amount on each GitHub call, so every stage has a known duration. */
  const timed = (name: string, ms: Record<string, number>, rigOver: Parameters<typeof rig>[1] = {}) => {
    const time = clock();
    const github = githubFromScenario(scenario("cost", "infra-repo", name), { onCall: (method) => time.advance(ms[method] ?? 0) });
    const t = rig(github, rigOver);
    return { t, run: () => t.run({}, { now: time.now }) };
  };

  it("records the four steps in order, with the fetch time summed from every GitHub call", async () => {
    const { run } = timed("cdk-nat-three-azs", { getPullRequest: 120, listChangedFiles: 80, downloadSources: 900, getFileAtRef: 40 });
    const { result } = await run();
    expect(result.pipeline?.stages.map((s) => s.id)).toEqual(["fetch", "ast", "cost", "bedrock"]);
    expect(result.pipeline?.stages[0]).toEqual({ id: "fetch", status: "done", ms: 120 + 80 + 900 + 40 });
    expect(result.pipeline?.stages[2]).toEqual({ id: "cost", status: "done", ms: 0 });
    expect(result.pipeline?.stages[3]).toMatchObject({ id: "bedrock", status: "done" });
    expect(ScanResultSchema.safeParse(result).success).toBe(true);
  });

  it("marks Bedrock as a fallback, naming the failure, when the model fails", async () => {
    const failing: Summarizer = async () => {
      throw new SummarizerError("throttled");
    };
    const { run } = timed("cdk-nat-three-azs", {}, { summarizer: failing });
    expect((await run()).result.pipeline?.stages[3]).toEqual({ id: "bedrock", status: "fallback", ms: 0, detail: "throttled" });
  });

  it("marks a step skipped, with the reason, when it had nothing to do", async () => {
    const noFindings = await astRig("tax-body-only").run();
    expect(noFindings.result.pipeline?.stages).toEqual([
      { id: "fetch", status: "done", ms: 0 },
      { id: "ast", status: "done", ms: 0 },
      { id: "cost", status: "skipped", ms: 0, detail: "no CDK or Terraform files changed" },
      { id: "bedrock", status: "skipped", ms: 0, detail: "no high or critical findings" },
    ]);
    const onlyTerraform = await costRig("tf-nat-count").run();
    expect(onlyTerraform.result.pipeline?.stages[1]).toEqual({ id: "ast", status: "skipped", ms: 0, detail: "no TypeScript files changed" });
  });

  it("marks Bedrock skipped when too little of the budget is left", async () => {
    const { run } = timed("cdk-nat-three-azs", { downloadSources: 16_000 });
    expect((await run()).result.pipeline?.stages[3]).toEqual({ id: "bedrock", status: "skipped", ms: 0, detail: "not enough time left in the scan budget" });
  });

  it("returns the stored record unchanged for a cache hit", async () => {
    const t = costRig("cdk-nat-three-azs");
    const first = await t.run();
    const second = await t.run();
    expect(second.cached).toBe(true);
    expect(second.result.pipeline).toEqual(first.result.pipeline);
  });
});

describe("runScan: determinism (Constraint C4)", () => {
  const same = (a: ScanResult, b: ScanResult) => {
    expect(b.findings).toEqual(a.findings);
    expect(b.kpis).toEqual(a.kpis);
    expect(b.blastRadius).toEqual(a.blastRadius);
    expect(b.verdict.decision).toBe(a.verdict.decision);
    expect(b.limits).toEqual(a.limits);
  };

  it.each([
    ["ast", "shop-api", "delete-module"],
    ["ast", "shop-api", "arity-add-required-param"],
    ["cost", "infra-repo", "cdk-new-alb-and-eks"],
    ["cost", "infra-repo", "tf-new-expensive-resources"],
    ["cost", "infra-repo", "tf-security-new-risks"],
  ] as const)("%s %s %s: identical findings and KPIs from a fresh store, clock, and IDs, and in any input order", async (suite, repo, name) => {
    const s = scenario(suite, repo, name);
    const first = await rig(githubFromScenario(s)).run();
    const secondRig = rig(githubFromScenario(s));
    secondRig.time.advance(86_400_000);
    const second = await secondRig.run({}, { newId: () => scanId(555) });
    expect(second.result.scanId).not.toBe(first.result.scanId); // only the ID and time differ
    expect(second.result.createdAt).not.toBe(first.result.createdAt);
    same(first.result, second.result);

    const shuffled = await rig(fakeGithub({ files: [...s.headFiles].reverse(), changes: [...s.changes].reverse(), base: s.baseText })).run();
    same(first.result, shuffled.result);
  });

  it("does not depend on the model's wording: a failing and a succeeding Bedrock give the same findings and KPIs", async () => {
    const s = scenario("cost", "infra-repo", "tf-security-new-risks");
    const ok = await rig(githubFromScenario(s)).run();
    const failing: Summarizer = async () => { throw new SummarizerError("timeout"); };
    const down = await rig(githubFromScenario(s), { summarizer: failing }).run();
    expect(down.result.findings.map((f) => [f.id, f.severity, f.file, f.line])).toEqual(ok.result.findings.map((f) => [f.id, f.severity, f.file, f.line]));
    expect(down.result.kpis).toEqual(ok.result.kpis);
    expect(down.result.verdict.decision).toBe(ok.result.verdict.decision);
  });
});

describe("runScan: a very large PR can never produce an oversized stored result", () => {
  it("lists 500 of 700 changed files, counts all 700, and stays within the size budget", async () => {
    const paths = Array.from({ length: 700 }, (_, i) => `src/generated/g${String(i).padStart(3, "0")}.ts`);
    const t = rig(
      fakeGithub({
        files: paths.map((path): SourceFile => ({ path, text: "export const v = 1;\n" })),
        changes: paths.map((path): ChangedFile => ({ path, status: "modified", changed: ALL_LINES })),
      }),
    );
    const { result } = await t.run();
    expect(result.blastRadius.changedFiles).toHaveLength(500);
    expect(result.blastRadius.totalChangedFiles).toBe(700);
    expect(result.kpis.blastRadiusFiles).toBe(700); // counted from the full list, not the listed 500
    expect(serializedBytes(result)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(await t.store.get(REF, PR.headSha)).toEqual(result);
  });

  it("trims a result whose text fields are hostile, and still returns what it stored", async () => {
    const evil = `${"\u0001".repeat(250)}`;
    const importers: SourceFile[] = Array.from({ length: 50 }, (_, i) => ({ path: `src/${"d".repeat(900)}${String(i).padStart(2, "0")}.ts`, text: `import { x } from "./lib.js"; // ${evil}\n` }));
    const t = rig(fakeGithub({ files: importers, changes: [{ path: "src/lib.ts", status: "removed", changed: NO_LINES }] }));
    const { result } = await t.run();
    expect(serializedBytes(result)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(ScanResultSchema.safeParse(result).success).toBe(true);
    expect(result.verdict.decision).toBe("BLOCK");
    expect(result.kpis.criticalRisks).toBe(50); // the verdict and KPIs describe the scan, not the trimmed listing
    expect(await t.store.get(REF, PR.headSha)).toEqual(result);
  });
});
