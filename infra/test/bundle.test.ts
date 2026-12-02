/**
 * Builds the four handlers with esbuild, using the same options the stack gives `NodejsFunction`, and runs
 * what comes out. A CloudFormation template cannot show that a bundle works: an import that does not resolve,
 * a dynamic `require` that breaks in a single CommonJS file, or the TypeScript compiler API failing after
 * minification would all synthesize cleanly and fail on the first invocation.
 *
 * Nothing here calls AWS or GitHub. The bundles load against the repository's own node_modules, where the
 * AWS SDK (left external, as the Lambda runtime provides it) resolves.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build, type Metafile } from "esbuild";
import { BUNDLED_EXTERNALS, BUNDLE_MINIFY, BUNDLE_TARGET, HANDLERS_DIR, HANDLER_FILES, REPO_ROOT } from "../lib/backend-function";

const OUT = path.join(REPO_ROOT, "node_modules", ".cache", "blastguard-bundle-test");
// The tests run as CommonJS, like the CDK app, where `require` is a given.
declare const require: (id: string) => unknown;

/** The same options NodejsFunction passes to esbuild: platform node, CommonJS, one file, SDK external. */
async function bundle(entry: string, name: string): Promise<{ file: string; metafile: Metafile; bytes: number }> {
  const file = path.join(OUT, `${name}.js`);
  const result = await build({
    entryPoints: [entry],
    outfile: file,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: BUNDLE_TARGET,
    minify: BUNDLE_MINIFY,
    sourcemap: false,
    external: [...BUNDLED_EXTERNALS],
    metafile: true,
    logLevel: "silent",
    absWorkingDir: REPO_ROOT,
  });
  expect(result.errors).toEqual([]);
  expect(result.warnings, JSON.stringify(result.warnings.map((w) => w.text))).toEqual([]);
  return { file, metafile: result.metafile, bytes: statSync(file).size };
}

const built = new Map<string, Awaited<ReturnType<typeof bundle>>>();

beforeAll(async () => {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  for (const [name, file] of Object.entries(HANDLER_FILES)) built.set(name, await bundle(path.join(HANDLERS_DIR, file), name));
}, 120_000);

afterAll(() => rmSync(OUT, { recursive: true, force: true }));

const inputs = (name: string): string[] => Object.keys(built.get(name)?.metafile.inputs ?? {}).map((p) => p.replace(/\\/g, "/"));
const externals = (name: string): string[] =>
  [...new Set(Object.values(built.get(name)?.metafile.outputs ?? {}).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path)))].sort();

describe("esbuild bundles (Task 13.1)", () => {
  it("builds all four handlers with no error and no warning", () => {
    expect([...built.keys()].sort()).toEqual(["analyzePr", "commentWorker", "history", "webhook"]);
    for (const { bytes } of built.values()) expect(bytes).toBeGreaterThan(10_000);
  });

  it("keeps each bundle far below Lambda's 50 MB zip limit and 250 MB unzipped limit", () => {
    for (const [name, { bytes }] of built) expect(bytes, name).toBeLessThan(10 * 1024 * 1024);
  });

  const sdk = (name: string) => externals(name).filter((external) => external.startsWith("@aws-sdk/"));

  it("leaves the AWS SDK to the runtime: nothing from @aws-sdk or @smithy is inside any bundle", () => {
    for (const name of built.keys()) {
      expect(inputs(name).filter((input) => input.includes("node_modules/@aws-sdk/") || input.includes("node_modules/@smithy/")), name).toEqual([]);
    }
  });

  it("imports only the SDK clients each function uses, so a function cannot reach a service its role does not allow", () => {
    expect(sdk("analyzePr")).toEqual(["@aws-sdk/client-bedrock-runtime", "@aws-sdk/client-dynamodb", "@aws-sdk/client-ssm", "@aws-sdk/lib-dynamodb"]);
    expect(sdk("commentWorker")).toEqual(["@aws-sdk/client-bedrock-runtime", "@aws-sdk/client-dynamodb", "@aws-sdk/client-ssm", "@aws-sdk/lib-dynamodb"]);
    expect(sdk("history")).toEqual(["@aws-sdk/client-dynamodb", "@aws-sdk/lib-dynamodb"]);
    expect(sdk("webhook")).toEqual(["@aws-sdk/client-lambda", "@aws-sdk/client-ssm"]);
  });

  it("imports no module a Lambda runtime lacks: only Node built-ins, the SDK, and one optional package TypeScript guards", () => {
    for (const name of built.keys()) {
      for (const external of externals(name)) {
        const builtIn = external.startsWith("node:") || ["crypto", "fs", "path", "os", "inspector", "perf_hooks", "stream", "util", "zlib"].includes(external);
        const guarded = external === "source-map-support"; // TypeScript requires it inside try { } catch { }
        expect(builtIn || guarded || external.startsWith("@aws-sdk/"), `${name} imports ${external}`).toBe(true);
      }
    }
    expect(externals("history").concat(externals("webhook")).filter((external) => external === "source-map-support")).toEqual([]);
  });

  it("bundles the TypeScript compiler API only into the two functions that parse code", () => {
    const withTs = (name: string) => inputs(name).some((input) => input.includes("@typescript/old/lib/typescript.js"));
    expect(withTs("analyzePr")).toBe(true);
    expect(withTs("commentWorker")).toBe(true);
    expect(withTs("history")).toBe(false);
    expect(withTs("webhook")).toBe(false);
  });

  it("keeps the small functions small: webhook and history bundle no analysis code", () => {
    for (const name of ["webhook", "history"]) {
      expect(built.get(name)?.bytes, name).toBeLessThan(1024 * 1024);
      expect(inputs(name).filter((input) => /\/(ast|cost)\//.test(input)), name).toEqual([]);
    }
  });

  it("pulls in nothing from infra/, web/, or tests", () => {
    for (const name of built.keys()) {
      expect(inputs(name).filter((input) => /(^|\/)(infra|web|test)\//.test(input)), name).toEqual([]);
    }
  });
});

describe("the bundles run (Task 13.1)", () => {
  /** Loads a bundle the way Lambda does: `require` the file and read `handler`. */
  const load = (name: string): { handler: (event: unknown) => Promise<{ statusCode: number; body?: string; headers?: Record<string, string> }> } =>
    require(built.get(name)?.file ?? "") as never;

  it.each(["analyzePr", "history", "webhook", "commentWorker"])("%s loads as one CommonJS file and exports a handler function", (name) => {
    expect(typeof load(name).handler).toBe("function");
  });

  const apiEvent = (method: string, path: string, body?: string, headers: Record<string, string> = {}) => ({
    version: "2.0",
    routeKey: `${method} ${path}`,
    rawPath: path,
    rawQueryString: "",
    headers: { "content-type": "application/json", ...headers },
    requestContext: { requestId: "bundle-test", http: { method, path } },
    ...(body === undefined ? {} : { body }),
    isBase64Encoded: false,
  });

  it("the analyze handler, bundled, rejects a bad request with the documented envelope and no AWS call", async () => {
    const response = await load("analyzePr").handler(apiEvent("POST", "/api/analyze-pr", '{"prUrl": "https://gitlab.com/a/b/pull/1"}'));
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body ?? "")).toEqual({ error: { code: "INVALID_PR_URL", message: "The URL must look like https://github.com/{owner}/{repo}/pull/{number}." } });
    expect(response.headers).toMatchObject({ "cache-control": "no-store", "content-type": "application/json; charset=utf-8" });

    const notJson = await load("analyzePr").handler(apiEvent("POST", "/api/analyze-pr", "{"));
    expect(notJson.statusCode).toBe(400);
    expect(JSON.parse(notJson.body ?? "").error.code).toBe("INVALID_REQUEST");
  });

  it("the webhook handler, bundled, refuses an unsigned delivery before reading any configuration", async () => {
    const response = await load("webhook").handler(apiEvent("POST", "/api/webhook", "{}", { "x-github-event": "ping" }));
    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body ?? "").error.code).toBe("INVALID_SIGNATURE");
  });

  it("every handler, bundled, answers an unknown method with 404 NOT_FOUND", async () => {
    for (const [name, route] of [["analyzePr", "/api/analyze-pr"], ["history", "/api/history"], ["webhook", "/api/webhook"]] as const) {
      const response = await load(name).handler(apiEvent("DELETE", route));
      expect(response.statusCode, name).toBe(404);
      expect(JSON.parse(response.body ?? "").error.code).toBe("NOT_FOUND");
    }
  });

  it("the bundled history handler fails closed with a generic 500 when its table is not configured", async () => {
    const saved = process.env["TABLE_NAME"];
    delete process.env["TABLE_NAME"];
    try {
      const response = await load("history").handler(apiEvent("GET", "/api/history"));
      expect(response.statusCode).toBe(500);
      expect(JSON.parse(response.body ?? "")).toEqual({ error: { code: "INTERNAL_ERROR", message: "An internal error occurred." } });
      expect(response.body).not.toContain("TABLE_NAME");
    } finally {
      if (saved !== undefined) process.env["TABLE_NAME"] = saved;
    }
  });

  it("the minified TypeScript compiler API still parses code, in a bundled CommonJS file", async () => {
    // The analyze bundle only exports `handler`, so build the engine on its own with the same options and run it.
    const engine = await bundle(path.join(REPO_ROOT, "backend", "src", "ast", "index.ts"), "engine");
    const { analyzeAst } = require(engine.file) as { analyzeAst: (input: unknown) => { candidates: Array<{ ruleId: string; file: string; line: number; severity: string }>; blastRadius: { totalImpacted: number; impacted: Array<{ file: string; depth: number }> } } };

    const changed = { kind: "all" as const };
    const result = analyzeAst({
      files: [
        { path: "src/money.ts", text: "export function formatMoney(value: number): string {\n  return String(value);\n}\n" },
        { path: "src/invoice.ts", text: 'import { formatMoney, parseMoney } from "./money.js";\nexport const a = formatMoney(1);\n' },
        { path: "src/report.ts", text: 'import { a } from "./invoice.js";\nexport const b = a;\n' },
      ],
      changes: [{ path: "src/money.ts", status: "modified", changed }],
    });
    expect(result.candidates.map((c) => [c.ruleId, c.file, c.line, c.severity])).toEqual([["AST_MISSING_EXPORT", "src/invoice.ts", 1, "CRITICAL"]]);
    expect(result.blastRadius.impacted).toEqual([
      { file: "src/invoice.ts", depth: 1, via: "src/money.ts", line: 1 },
      { file: "src/report.ts", depth: 2, via: "src/invoice.ts", line: 1 },
    ]);
  });

  it("the cost engine and the Terraform scanner also run bundled", async () => {
    const engine = await bundle(path.join(REPO_ROOT, "backend", "src", "cost", "index.ts"), "cost");
    const { analyzeCost } = require(engine.file) as { analyzeCost: (input: unknown) => { estMonthlyDeltaUsd: number; candidates: Array<{ ruleId: string; severity: string; monthlyUsdDelta?: number }> } };
    const result = analyzeCost({
      changedIacFiles: [{ path: "main.tf", status: "added", headText: 'resource "aws_nat_gateway" "n" {\n  count = 3\n}\n', baseText: undefined, changed: { kind: "all" } }],
    });
    expect(result.estMonthlyDeltaUsd).toBe(98.55);
    expect(result.candidates.map((c) => [c.ruleId, c.severity, c.monthlyUsdDelta])).toEqual([["COST_NAT_GATEWAY", "HIGH", 98.55]]);
  });

  it("starts in a clean process where source-map-support does not exist, as on Lambda, and answers a request", () => {
    // TypeScript requires source-map-support inside try/catch. A Lambda runtime has no such package, so load each
    // bundle in a fresh Node process from a folder with no node_modules above it, and check the optional package
    // really cannot be found there. The AWS SDK is replaced by a stub, since the runtime would provide it.
    const sandbox = path.join(OUT, "clean-process");
    const sdk = path.join(sandbox, "node_modules", "@aws-sdk");
    const stub = "const C = class { send() { throw new Error('no network in this test'); } }; module.exports = new Proxy({}, { get: () => C });";
    for (const client of ["client-bedrock-runtime", "client-dynamodb", "client-lambda", "client-ssm", "lib-dynamodb"]) {
      mkdirSync(path.join(sdk, client), { recursive: true });
      writeFileSync(path.join(sdk, client, "index.js"), stub);
    }

    const event = {
      version: "2.0",
      routeKey: "POST /api/analyze-pr",
      rawPath: "/api/analyze-pr",
      rawQueryString: "",
      headers: {},
      requestContext: { requestId: "clean", http: { method: "POST", path: "/api/analyze-pr" } },
      body: JSON.stringify({ prUrl: "not a url" }),
      isBase64Encoded: false,
    };
    const probe = [
      "let found = true;",
      'try { require.resolve("source-map-support"); } catch { found = false; }',
      'if (found) { console.log("FAIL: source-map-support resolves here"); process.exit(2); }',
      "const bundle = require(process.argv[2]);",
      // The worker takes an invoke event, not an HTTP one, so it is only loaded; the analyze handler is called.
      'if (process.argv[3] !== "call") { console.log(typeof bundle.handler); process.exit(0); }',
      `bundle.handler(${JSON.stringify(event)}).then((r) => console.log(r.statusCode + " " + JSON.parse(r.body).error.code));`,
    ].join("\n");
    const probeFile = path.join(sandbox, "probe.js");
    writeFileSync(probeFile, probe);

    for (const name of ["analyzePr", "commentWorker"]) {
      const copy = path.join(sandbox, `${name}.js`);
      writeFileSync(copy, readFileSync(built.get(name)?.file ?? ""));
      const args = [probeFile, copy, ...(name === "analyzePr" ? ["call"] : [])];
      const run = spawnSync(process.execPath, args, { cwd: sandbox, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "" } });
      expect(run.stderr, name).toBe("");
      expect(run.status, name).toBe(0);
      const lines = run.stdout.trim().split("\n");
      expect(lines.at(-1), name).toBe(name === "analyzePr" ? "400 INVALID_PR_URL" : "function");
      if (name === "analyzePr") {
        // The handler logs one structured line, and it names the code, not the request.
        expect(JSON.parse(lines[0] ?? "")).toEqual({ level: "info", event: "request_rejected", requestId: "clean", route: "analyze-pr", code: "INVALID_PR_URL", status: 400 });
      }
    }
    expect(existsSync(path.join(sandbox, "node_modules", "source-map-support"))).toBe(false);
  });

  it("every bundle is a single file with no relative import left unresolved", () => {
    for (const { file } of built.values()) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/require\(["']\.{1,2}\//);
      expect(text).not.toMatch(/import\s+[^"']*from\s*["']\.{1,2}\//);
    }
  });
});
