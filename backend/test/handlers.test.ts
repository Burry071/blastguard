import type { APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";
import { SummarizerError, type Summarizer } from "../src/bedrock/summarize.js";
import { loadConfig } from "../src/config.js";
import { ApiErrorSchema, HistoryResponseSchema, ScanResultSchema } from "../src/contracts.js";
import { AppError } from "../src/errors.js";
import { createAnalyzeHandler, type AnalyzeDeps } from "../src/handlers/analyze-pr.js";
import { failureResponse, header, rawBody } from "../src/handlers/common.js";
import { createHistoryHandler } from "../src/handlers/history.js";
import { createRuntime, type Runtime } from "../src/handlers/runtime.js";
import { createLogger } from "../src/log.js";
import { createMemoryScanStore, type MemoryScanStore } from "../src/store/memory.js";
import { analyzeEvent, apiEvent, bodyOf, captureLogs } from "./helpers/api-event.js";
import { githubFromScenario, fakeGithub, type FakeGithub } from "./helpers/fake-github.js";
import { PR, REF } from "./helpers/fake-github.js";
import { at, scanId, scanResult } from "./helpers/scan.js";
import { loadScenario } from "./helpers/scenario.js";

const PR_URL = "https://github.com/acme/shop/pull/42";
const ENV = { TABLE_NAME: "blastguard-scans" };

const modelAnswer: Summarizer = async (payload) => ({
  review: { summary: `Model summary of ${payload.findings.length} findings.`, fixes: [] },
  modelId: "test-model",
});

interface Rig {
  readonly handler: ReturnType<typeof createAnalyzeHandler>;
  readonly github: FakeGithub;
  readonly store: MemoryScanStore;
  readonly summarizer: ReturnType<typeof vi.fn<Summarizer>>;
  readonly getRuntime: ReturnType<typeof vi.fn<() => Runtime>>;
  readonly logs: ReturnType<typeof captureLogs>;
}

function rig(over: { github?: FakeGithub; env?: Record<string, string>; summarizer?: Summarizer } = {}): Rig {
  const github = over.github ?? githubFromScenario(loadScenario("cost", "infra-repo", "cdk-nat-three-azs"));
  const store = createMemoryScanStore();
  const summarizer = vi.fn<Summarizer>(over.summarizer ?? modelAnswer);
  const logs = captureLogs();
  const runtime: Runtime = {
    config: loadConfig({ ...ENV, ...over.env }),
    github,
    store,
    summarizer,
    secrets: { get: async () => undefined },
  };
  const getRuntime = vi.fn<() => Runtime>(() => runtime);
  let ids = 0;
  const deps: AnalyzeDeps = { getRuntime, now: () => 1_800_000_000_000, newId: () => scanId(++ids), logger: logs.logger };
  return { handler: createAnalyzeHandler(deps), github, store, summarizer, getRuntime, logs };
}

/** Asserts the response is the shared error envelope and returns its code. */
function errorOf(result: APIGatewayProxyStructuredResultV2): { code: string; message: string } {
  const parsed = ApiErrorSchema.safeParse(bodyOf(result as { body?: string }));
  expect(parsed.success, JSON.stringify(result)).toBe(true);
  return (parsed.data as { error: { code: string; message: string } }).error;
}

const NO_CALLS = { getPullRequest: 0, listChangedFiles: 0, downloadSources: 0, fileRequests: [], sourcePaths: [] };

describe("POST /api/analyze-pr", () => {
  describe("success (Requirement 1.11)", () => {
    it("returns 200 with a ScanResult that matches the contract, never cached", async () => {
      const t = rig();
      const result = await t.handler(analyzeEvent({ prUrl: PR_URL }));

      expect(result.statusCode).toBe(200);
      expect(result.headers).toMatchObject({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      const parsed = ScanResultSchema.safeParse(bodyOf(result as { body?: string }));
      expect(parsed.success).toBe(true);
      const scan = parsed.data!;
      expect(scan).toMatchObject({ source: "api", pr: { owner: "acme", repo: "shop", number: 42 }, verdict: { decision: "REVIEW", source: "bedrock" } });
      expect(scan.findings.map((f) => [f.ruleId, f.severity])).toEqual([["COST_NAT_GATEWAY", "HIGH"]]);
      expect(scan.kpis.estMonthlyDeltaUsd).toBe(65.7);
      expect(await t.store.get(REF, PR.headSha)).toEqual(scan); // stored
    });

    it.each([
      ["a trailing /files", `${PR_URL}/files`],
      ["a trailing /commits", `${PR_URL}/commits`],
      ["a query string", `${PR_URL}?diff=split`],
      ["a fragment", `${PR_URL}/files#diff-abc`],
    ])("accepts a URL with %s", async (_name, prUrl) => {
      expect((await rig().handler(analyzeEvent({ prUrl }))).statusCode).toBe(200);
    });

    it("accepts a base64-encoded body, which is how API Gateway delivers some bodies", async () => {
      const body = Buffer.from(JSON.stringify({ prUrl: PR_URL }), "utf8").toString("base64");
      expect((await rig().handler(analyzeEvent(body, { isBase64Encoded: true }))).statusCode).toBe(200);
    });

    it("says whether the result came from the cache, in the x-blastguard-cache header", async () => {
      const t = rig();
      expect((await t.handler(analyzeEvent({ prUrl: PR_URL }))).headers).toMatchObject({ "x-blastguard-cache": "miss" });
      expect((await t.handler(analyzeEvent({ prUrl: PR_URL }))).headers).toMatchObject({ "x-blastguard-cache": "hit" });
      const failed = await t.handler(analyzeEvent({ prUrl: "https://gitlab.com/a/b/pull/1" }));
      expect(failed.headers?.["x-blastguard-cache"]).toBeUndefined(); // only a scan result carries it
    });

    it("answers a repeat request for the same commit from the stored scan, without analyzing again", async () => {
      const t = rig();
      const first = bodyOf((await t.handler(analyzeEvent({ prUrl: PR_URL }))) as { body?: string });
      const second = bodyOf((await t.handler(analyzeEvent({ prUrl: PR_URL }))) as { body?: string });
      expect(second).toEqual(first);
      expect(t.github.calls.downloadSources).toBe(1);
      expect(t.github.calls.listChangedFiles).toBe(1);
      expect(t.summarizer).toHaveBeenCalledTimes(1);
    });

    it("still returns 200 with the deterministic summary when Bedrock fails (Requirement 1.10)", async () => {
      const failing: Summarizer = async () => {
        throw new SummarizerError("throttled");
      };
      const result = await rig({ summarizer: failing }).handler(analyzeEvent({ prUrl: PR_URL }));
      expect(result.statusCode).toBe(200);
      expect(ScanResultSchema.parse(bodyOf(result as { body?: string })).verdict.source).toBe("deterministic");
    });
  });

  describe("invalid requests: 400, and no outbound call (Requirement 1.2)", () => {
    const tooLarge = JSON.stringify({ prUrl: PR_URL, padding: "x".repeat(5000) });

    it.each([
      ["no body", undefined],
      ["an empty body", ""],
      ["text that is not JSON", "not json"],
      ["truncated JSON", '{"prUrl": "https://github.com'],
      ["JSON null", "null"],
      ["a JSON array", '["a"]'],
      ["a JSON number", "42"],
      ["a JSON string", '"https://github.com/acme/shop/pull/42"'],
      ["an object with no prUrl", "{}"],
      ["a prUrl that is a number", '{"prUrl": 42}'],
      ["a prUrl that is null", '{"prUrl": null}'],
      ["a prUrl that is an array", '{"prUrl": ["https://github.com/acme/shop/pull/42"]}'],
      ["a prUrl over 300 characters", JSON.stringify({ prUrl: `${PR_URL}?${"a".repeat(300)}` })],
      ["a body over 4 KB", tooLarge],
    ])("rejects %s with INVALID_REQUEST", async (_name, body) => {
      const t = rig();
      const result = await t.handler(analyzeEvent(body as string));
      expect(result.statusCode).toBe(400);
      expect(errorOf(result).code).toBe("INVALID_REQUEST");
      expect(t.getRuntime).not.toHaveBeenCalled(); // not even the AWS clients were built
      expect(t.github.calls).toEqual(NO_CALLS);
      expect(t.summarizer).not.toHaveBeenCalled();
      expect(t.store.items()).toEqual([]);
    });

    it("accepts a body of exactly 4,096 bytes and rejects 4,097", async () => {
      const pad = (size: number) => {
        const json = JSON.stringify({ prUrl: PR_URL });
        return json + " ".repeat(size - Buffer.byteLength(json, "utf8"));
      };
      expect(Buffer.byteLength(pad(4096))).toBe(4096);
      expect((await rig().handler(analyzeEvent(pad(4096)))).statusCode).toBe(200);
      const over = await rig().handler(analyzeEvent(pad(4097)));
      expect(over.statusCode).toBe(400);
      expect(errorOf(over).code).toBe("INVALID_REQUEST");
    });

    it("measures bytes, not characters, and the decoded size of a base64 body", async () => {
      const multibyte = JSON.stringify({ prUrl: PR_URL, note: "\u20ac".repeat(1400) }); // 1,400 characters, 4,200 bytes
      expect(multibyte.length).toBeLessThan(4096);
      expect((await rig().handler(analyzeEvent(multibyte))).statusCode).toBe(400);
      const encoded = Buffer.from(JSON.stringify({ prUrl: PR_URL, note: "x".repeat(4100) }), "utf8").toString("base64");
      expect((await rig().handler(analyzeEvent(encoded, { isBase64Encoded: true }))).statusCode).toBe(400);
    });

    it("does not echo the body in the error or the logs", async () => {
      const t = rig();
      const result = await t.handler(analyzeEvent('{"prUrl": 7, "token": "ghp_TOPSECRET"}'));
      expect(result.statusCode).toBe(400);
      expect(result.body).not.toContain("TOPSECRET");
      expect(t.logs.text()).not.toContain("TOPSECRET");
      const garbage = await t.handler(analyzeEvent("ghp_TOPSECRET {"));
      expect(garbage.body).not.toContain("TOPSECRET");
      expect(t.logs.text()).not.toContain("TOPSECRET");
    });
  });

  describe("URLs outside the grammar: 400 INVALID_PR_URL, and no outbound call", () => {
    it.each([
      ["another host", "https://gitlab.com/acme/shop/pull/42"],
      ["http", "http://github.com/acme/shop/pull/42"],
      ["a missing number", "https://github.com/acme/shop/pull/"],
      ["an issue", "https://github.com/acme/shop/issues/42"],
      ["path traversal", "https://github.com/acme/shop/pull/42/../../../etc/passwd"],
      ["an encoded slash", "https://github.com/acme%2Fx/shop/pull/42"],
      ["a lookalike host", "https://github.com.evil.example/acme/shop/pull/42"],
      ["userinfo", "https://github.com@evil.example/acme/shop/pull/42"],
      ["a metadata address", "http://169.254.169.254/latest/meta-data/"],
      ["an empty string", ""],
      ["plain text", "give me the diff"],
    ])("rejects %s", async (_name, prUrl) => {
      const t = rig();
      const result = await t.handler(analyzeEvent({ prUrl }));
      expect(result.statusCode).toBe(400);
      expect(errorOf(result).code).toBe("INVALID_PR_URL");
      expect(t.getRuntime).not.toHaveBeenCalled();
      expect(t.github.calls).toEqual(NO_CALLS);
    });
  });

  describe("ALLOWED_OWNERS (403 OWNER_NOT_ALLOWED)", () => {
    it("refuses an owner outside the list, before any outbound call", async () => {
      const t = rig({ env: { ALLOWED_OWNERS: "octo-org,someone" } });
      const result = await t.handler(analyzeEvent({ prUrl: PR_URL }));
      expect(result.statusCode).toBe(403);
      expect(errorOf(result).code).toBe("OWNER_NOT_ALLOWED");
      expect(t.github.calls).toEqual(NO_CALLS);
    });

    it("allows a listed owner whatever the case, and any owner when the list is empty", async () => {
      expect((await rig({ env: { ALLOWED_OWNERS: "ACME" } }).handler(analyzeEvent({ prUrl: PR_URL }))).statusCode).toBe(200);
      expect((await rig({ env: { ALLOWED_OWNERS: "" } }).handler(analyzeEvent({ prUrl: PR_URL }))).statusCode).toBe(200);
    });

    it("does not let a look-alike owner through", async () => {
      const t = rig({ env: { ALLOWED_OWNERS: "acme" } });
      expect((await t.handler(analyzeEvent({ prUrl: "https://github.com/acme-evil/shop/pull/42" }))).statusCode).toBe(403);
    });
  });

  describe("errors from the scan", () => {
    const failing = (code: ConstructorParameters<typeof AppError>[0], message = "x") =>
      rig({ github: fakeGithub({ files: [], changes: [], onCall: async (method) => { if (method === "getPullRequest") throw new AppError(code, message); } }) });

    it("returns 404 PR_NOT_FOUND for a private repository, and stores nothing (Requirement 1.3)", async () => {
      const t = rig({ github: githubFromScenario(loadScenario("cost", "infra-repo", "cdk-nat-three-azs"), { isPrivate: true }) });
      const result = await t.handler(analyzeEvent({ prUrl: PR_URL }));
      expect(result.statusCode).toBe(404);
      expect(errorOf(result).code).toBe("PR_NOT_FOUND");
      expect(t.github.calls).toMatchObject({ listChangedFiles: 0, downloadSources: 0 });
      expect(t.store.items()).toEqual([]);
    });

    it.each([
      ["PR_NOT_FOUND", 404],
      ["GITHUB_UNAVAILABLE", 502],
      ["GITHUB_RATE_LIMITED", 503],
      ["SCAN_TIMEOUT", 504],
    ] as const)("maps %s to HTTP %i with its own message", async (code, status) => {
      const result = await failing(code, "Something specific and safe.").handler(analyzeEvent({ prUrl: PR_URL }));
      expect(result.statusCode).toBe(status);
      expect(errorOf(result)).toEqual({ code, message: "Something specific and safe." });
    });

    it("hides the details of an unexpected error, and logs them instead", async () => {
      const t = rig({ github: fakeGithub({ files: [], changes: [], onCall: async () => { throw new TypeError("cannot read properties of undefined (reading 'secretField')"); } }) });
      const result = await t.handler(analyzeEvent({ prUrl: PR_URL }));
      expect(result.statusCode).toBe(500);
      expect(errorOf(result)).toEqual({ code: "INTERNAL_ERROR", message: "An internal error occurred." });
      expect(result.body).not.toContain("secretField");
      expect(result.body).not.toMatch(/stack|at .*\(/i);
      expect(t.logs.lines.at(-1)).toMatchObject({ level: "error", event: "request_crashed", errorName: "TypeError", status: 500, requestId: "req-1" });
    });

    it("hides a configuration problem from the caller too", async () => {
      const logs = captureLogs();
      const handler = createAnalyzeHandler({ getRuntime: () => createRuntime({}), now: Date.now, newId: () => scanId(1), logger: logs.logger });
      const result = await handler(analyzeEvent({ prUrl: PR_URL }));
      expect(result.statusCode).toBe(500);
      expect(errorOf(result).message).toBe("An internal error occurred.");
      expect(result.body).not.toContain("TABLE_NAME");
      expect(logs.text()).toContain("Invalid configuration: TABLE_NAME"); // the operator can still see it
    });

    it("returns 404 NOT_FOUND for any other method", async () => {
      for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
        const result = await rig().handler(analyzeEvent({ prUrl: PR_URL }, { method }));
        expect(result.statusCode).toBe(404);
        expect(errorOf(result).code).toBe("NOT_FOUND");
      }
    });
  });

  describe("logging", () => {
    it("logs identifiers, counts, and timings, and never the body, the PR title, or source text", async () => {
      const t = rig();
      await t.handler(analyzeEvent({ prUrl: PR_URL }, { requestId: "req-42" }));
      const done = t.logs.lines.find((line) => line["event"] === "scan_done");
      expect(done).toMatchObject({ level: "info", requestId: "req-42", route: "analyze-pr", owner: "acme", repo: "shop", pr: 42, status: 200, cached: false, decision: "REVIEW", findings: 1, truncated: false });
      expect(Object.keys(done ?? {}).filter((key) => key.startsWith("ms_")).sort()).toEqual(["ms_analysis", "ms_base", "ms_bedrock", "ms_cache", "ms_files", "ms_pull", "ms_sources", "ms_store"]);
      const text = t.logs.text();
      for (const forbidden of ["natGateways", "Add NAT gateways", "maxAzs", "prUrl", "authorization"]) expect(text, forbidden).not.toContain(forbidden);
    });
  });
});

describe("GET /api/history", () => {
  const history = (store = createMemoryScanStore()) => {
    const logs = captureLogs();
    return { store, logs, handler: createHistoryHandler({ getRuntime: () => ({ store }), logger: logs.logger }) };
  };
  const get = (over = {}) => apiEvent({ method: "GET", path: "/api/history", ...over });

  it("returns { scans: [] } with 200 when there are no scans (Requirement 3.3)", async () => {
    const result = await history().handler(get());
    expect(result.statusCode).toBe(200);
    expect(bodyOf(result as { body?: string })).toEqual({ scans: [] });
  });

  it("returns the newest public scans first, and sets Cache-Control: no-store (Requirements 3.1, 3.4)", async () => {
    const t = history();
    const base = scanResult();
    for (const n of [2, 5, 1, 4, 3]) {
      await t.store.put(scanResult({ scanId: scanId(n), createdAt: at(n), pr: { ...base.pr, number: n, headSha: n.toString(16).padStart(40, "0") } }), "public");
    }
    const result = await t.handler(get());
    expect(result.statusCode).toBe(200);
    expect(result.headers).toMatchObject({ "cache-control": "no-store", "content-type": "application/json; charset=utf-8" });
    const parsed = HistoryResponseSchema.safeParse(bodyOf(result as { body?: string }));
    expect(parsed.success).toBe(true);
    expect(parsed.data?.scans.map((s) => s.pr.number)).toEqual([5, 4, 3, 2, 1]);
  });

  it("returns at most 20 scans", async () => {
    const t = history();
    const base = scanResult();
    for (let n = 1; n <= 25; n++) {
      await t.store.put(scanResult({ scanId: scanId(n), createdAt: at(n), pr: { ...base.pr, number: n, headSha: n.toString(16).padStart(40, "0") } }), "public");
    }
    const scans = HistoryResponseSchema.parse(bodyOf((await t.handler(get())) as { body?: string })).scans;
    expect(scans).toHaveLength(20);
    expect(scans[0]?.pr.number).toBe(25);
  });

  it("never includes a private scan (Requirement 2.9)", async () => {
    const t = history();
    const base = scanResult();
    await t.store.put(scanResult({ scanId: scanId(1), createdAt: at(1), pr: { ...base.pr, number: 1, headSha: "1".padStart(40, "0") } }), "public");
    await t.store.put(scanResult({ scanId: scanId(2), createdAt: at(2), pr: { ...base.pr, number: 2, headSha: "2".padStart(40, "0"), title: "SECRET PRIVATE TITLE" } }), "private");
    const result = await t.handler(get());
    expect(HistoryResponseSchema.parse(bodyOf(result as { body?: string })).scans.map((s) => s.pr.number)).toEqual([1]);
    expect(result.body).not.toContain("SECRET PRIVATE TITLE");
  });

  it("reads through one recentPublic call and never a scan of the table", async () => {
    const t = history();
    const recent = vi.spyOn(t.store, "recentPublic");
    await t.handler(get());
    expect(recent).toHaveBeenCalledTimes(1);
    expect(recent).toHaveBeenCalledWith(20);
  });

  it("returns 404 NOT_FOUND for any method but GET", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const result = await history().handler(get({ method }));
      expect(result.statusCode).toBe(404);
      expect(errorOf(result).code).toBe("NOT_FOUND");
    }
  });

  it("returns a generic 500 when the store fails, and logs the cause", async () => {
    const t = history();
    vi.spyOn(t.store, "recentPublic").mockRejectedValue(Object.assign(new Error("ProvisionedThroughputExceeded on table blastguard-scans"), { name: "ProvisionedThroughputExceededException" }));
    const result = await t.handler(get());
    expect(result.statusCode).toBe(500);
    expect(errorOf(result)).toEqual({ code: "INTERNAL_ERROR", message: "An internal error occurred." });
    expect(result.body).not.toContain("blastguard-scans");
    expect(t.logs.lines.at(-1)).toMatchObject({ event: "request_crashed", errorName: "ProvisionedThroughputExceededException" });
  });
});

describe("request helpers", () => {
  it("rawBody returns the exact bytes, decoding base64 only when flagged", () => {
    expect(rawBody(apiEvent({ body: "héllo" }), 100).toString("utf8")).toBe("héllo");
    expect(rawBody(apiEvent({ body: Buffer.from("héllo").toString("base64"), isBase64Encoded: true }), 100).toString("utf8")).toBe("héllo");
    expect(rawBody(apiEvent({ body: "aGk=" }), 100).toString("utf8")).toBe("aGk="); // not flagged, so left alone
    expect(() => rawBody(apiEvent({}), 100)).toThrowError(expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(() => rawBody(apiEvent({ body: "x".repeat(101) }), 100)).toThrowError(expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(rawBody(apiEvent({ body: "x".repeat(100) }), 100)).toHaveLength(100);
  });

  it("header finds a header whatever its case", () => {
    const event = apiEvent({ headers: { "X-GitHub-Event": "ping" } });
    expect(header(event, "x-github-event")).toBe("ping");
    expect(header(event, "X-GITHUB-EVENT")).toBe("ping");
    expect(header(event, "missing")).toBeUndefined();
  });

  it("failureResponse sends the envelope with Cache-Control: no-store, and generic text for INTERNAL_ERROR", () => {
    const logs = captureLogs();
    const known = failureResponse(new AppError("INVALID_SIGNATURE", "The signature does not match."), logs.logger);
    expect(known).toMatchObject({ statusCode: 401, headers: { "cache-control": "no-store" } });
    expect(errorOf(known)).toEqual({ code: "INVALID_SIGNATURE", message: "The signature does not match." });
    const internal = failureResponse(new AppError("INTERNAL_ERROR", "Invalid configuration: TABLE_NAME"), logs.logger);
    expect(errorOf(internal).message).toBe("An internal error occurred.");
    expect(failureResponse("a thrown string", logs.logger).statusCode).toBe(500);
  });
});

describe("logger", () => {
  it("writes one JSON object per line, drops undefined fields, and cuts very long strings", () => {
    const lines: string[] = [];
    const log = createLogger({ service: "blastguard" }, (line) => lines.push(line));
    log.child({ requestId: "r1" }).info("thing", { count: 3, ok: true, skipped: undefined, long: "x".repeat(1000) });
    const parsed = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(parsed).toMatchObject({ level: "info", event: "thing", service: "blastguard", requestId: "r1", count: 3, ok: true });
    expect("skipped" in parsed).toBe(false);
    expect(String(parsed["long"])).toHaveLength(303);
    expect(lines).toHaveLength(1);
  });
});

describe("createRuntime", () => {
  it("builds the real clients without calling AWS or GitHub", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const runtime = createRuntime({ ...ENV, AWS_REGION: "us-east-1" });
    expect(runtime.config.tableName).toBe("blastguard-scans");
    expect(Object.keys(runtime).sort()).toEqual(["config", "github", "secrets", "store", "summarizer"]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("fails with a configuration error that names the variable", () => {
    expect(() => createRuntime({})).toThrowError(expect.objectContaining({ code: "INTERNAL_ERROR", message: "Invalid configuration: TABLE_NAME" }));
  });
});
