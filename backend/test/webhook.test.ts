import { describe, expect, it, vi } from "vitest";
import { loadWebhookConfig, Secret, type SecretLoader } from "../src/config.js";
import { ApiErrorSchema } from "../src/contracts.js";
import { AppError } from "../src/errors.js";
import { signBody } from "../src/github/signature.js";
import { createWebhookHandler, MAX_WEBHOOK_BODY_BYTES, SCAN_ACTIONS } from "../src/handlers/webhook.js";
import type { WebhookRuntime } from "../src/handlers/webhook-runtime.js";
import { apiEvent, bodyOf, captureLogs } from "./helpers/api-event.js";

const SECRET = "It's a Secret to Everybody";
const HEAD = "a".repeat(40);

interface Rig {
  readonly handler: ReturnType<typeof createWebhookHandler>;
  readonly invokeWorker: ReturnType<typeof vi.fn<(payload: unknown) => Promise<void>>>;
  readonly secretLookups: string[];
  readonly logs: ReturnType<typeof captureLogs>;
}

function rig(over: { secret?: string | undefined; env?: Record<string, string>; invokeFails?: boolean; secretFails?: boolean } = {}): Rig {
  const secretLookups: string[] = [];
  const invokeWorker = vi.fn<(payload: unknown) => Promise<void>>(async () => {
    if (over.invokeFails === true) throw new Error("AccessDeniedException: not authorized to perform lambda:InvokeFunction on arn:aws:lambda:us-east-1:123456789012:function:worker");
  });
  const secrets: SecretLoader = {
    async get(name) {
      secretLookups.push(name);
      if (over.secretFails === true) throw new AppError("INTERNAL_ERROR", "Could not read the SSM parameter /blastguard/webhook-secret.");
      return "secret" in over && over.secret === undefined ? undefined : new Secret(over.secret ?? SECRET);
    },
  };
  const runtime: WebhookRuntime = { config: loadWebhookConfig({ WORKER_FUNCTION_NAME: "blastguard-comment-worker", ...over.env }), secrets, invokeWorker };
  const logs = captureLogs();
  return { handler: createWebhookHandler({ getRuntime: () => runtime, logger: logs.logger }), invokeWorker, secretLookups, logs };
}

function payload(over: { action?: string; draft?: boolean; state?: string; owner?: string; repo?: string; number?: number; sha?: string } = {}) {
  return {
    action: over.action ?? "opened",
    number: over.number ?? 42,
    pull_request: {
      number: over.number ?? 42,
      state: over.state ?? "open",
      draft: over.draft ?? false,
      title: "Add NAT gateways",
      user: { login: "octocat" },
      head: { sha: over.sha ?? HEAD, ref: "feature" },
      base: { sha: "b".repeat(40), ref: "main", repo: { name: over.repo ?? "shop", full_name: "acme/shop", private: false, owner: { login: over.owner ?? "acme" } } },
    },
    repository: { name: "shop", owner: { login: "acme" } },
    sender: { login: "octocat" },
  };
}

interface DeliveryOptions {
  readonly event?: string | undefined;
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly secret?: string;
  readonly signature?: string | null;
  readonly contentType?: string;
  readonly base64?: boolean;
  readonly headers?: Record<string, string>;
}

/** A webhook delivery as API Gateway hands it over: signed over the exact body bytes. */
function delivery(o: DeliveryOptions = {}) {
  const text = o.rawBody ?? JSON.stringify(o.body ?? payload());
  const signature = o.signature === null ? undefined : (o.signature ?? signBody(text, o.secret ?? SECRET));
  return apiEvent({
    method: "POST",
    path: "/api/webhook",
    body: o.base64 === true ? Buffer.from(text, "utf8").toString("base64") : text,
    isBase64Encoded: o.base64 === true,
    headers: {
      "content-type": o.contentType ?? "application/json",
      ...(o.event === undefined && "event" in o ? {} : { "x-github-event": o.event ?? "pull_request" }),
      "x-github-delivery": "11111111-2222-3333-4444-555555555555",
      ...(signature === undefined ? {} : { "x-hub-signature-256": signature }),
      ...o.headers,
    },
  });
}

const errorCode = (result: { body?: string | undefined }): string => (ApiErrorSchema.parse(bodyOf(result)) as { error: { code: string } }).error.code;

describe("POST /api/webhook: signature (Requirements 2.1, 2.2)", () => {
  it("accepts a delivery signed with the secret", async () => {
    const t = rig();
    const result = await t.handler(delivery());
    expect(result.statusCode).toBe(202);
    expect(t.secretLookups).toEqual(["/blastguard/webhook-secret"]);
  });

  it.each([
    ["a missing signature header", { signature: null }],
    ["an empty signature", { signature: "" }],
    ["a signature made with another secret", { secret: "wrong-secret" }],
    ["a signature of another body", { signature: signBody("{}", SECRET) }],
    ["no sha256= prefix", { signature: signBody("x", SECRET).slice("sha256=".length) }],
    ["a sha1 signature", { signature: "sha1=0123456789abcdef0123456789abcdef01234567" }],
    ["a truncated signature", { signature: signBody(JSON.stringify(payload()), SECRET).slice(0, 40) }],
    ["uppercase hex", { signature: `sha256=${signBody(JSON.stringify(payload()), SECRET).slice(7).toUpperCase()}` }],
  ] as const)("answers 401 INVALID_SIGNATURE for %s, and does nothing else", async (_name, options) => {
    const t = rig();
    const result = await t.handler(delivery(options));
    expect(result.statusCode).toBe(401);
    expect(errorCode(result)).toBe("INVALID_SIGNATURE");
    expect(t.invokeWorker).not.toHaveBeenCalled();
  });

  it("rejects a body that was changed after it was signed, by even one byte", async () => {
    const t = rig();
    const text = JSON.stringify(payload());
    const signature = signBody(text, SECRET);
    for (const tampered of [text.replace("opened", "closed"), `${text} `, text.replace('"acme"', '"evil"'), JSON.stringify(JSON.parse(text), null, 2)]) {
      const result = await t.handler(delivery({ rawBody: tampered, signature }));
      expect(result.statusCode, tampered.slice(0, 40)).toBe(401);
    }
    expect(t.invokeWorker).not.toHaveBeenCalled();
  });

  it("checks the signature over the exact bytes, whitespace and key order included", async () => {
    const t = rig();
    const odd = '{"pull_request":{"number":7,"head":{"sha":"' + HEAD + '"},"base":{"repo":{"name":"shop","owner":{"login":"acme"}}}},   "action":"opened"}';
    expect((await t.handler(delivery({ rawBody: odd }))).statusCode).toBe(202);
    expect(t.invokeWorker).toHaveBeenCalledWith({ owner: "acme", repo: "shop", number: 7, headSha: HEAD });
  });

  it("checks a base64-encoded delivery against the decoded bytes", async () => {
    const t = rig();
    expect((await t.handler(delivery({ base64: true }))).statusCode).toBe(202);
    const text = JSON.stringify(payload());
    const unsigned = await t.handler(delivery({ base64: true, signature: signBody(Buffer.from(text).toString("base64"), SECRET) })); // signed over the base64 text: wrong
    expect(unsigned.statusCode).toBe(401);
  });

  it("answers 401 for any event type when the signature is wrong, so nothing leaks about what is handled", async () => {
    for (const event of ["ping", "pull_request", "push", "issues", "anything"]) {
      const t = rig();
      expect((await t.handler(delivery({ event, secret: "wrong" }))).statusCode, event).toBe(401);
    }
  });

  it("does not even read the secret when the header is missing", async () => {
    const t = rig();
    await t.handler(delivery({ signature: null }));
    expect(t.secretLookups).toEqual([]);
  });

  it("answers 500, not 401, when the deployment has no webhook secret, and never accepts the delivery", async () => {
    const t = rig({ secret: undefined });
    const result = await t.handler(delivery());
    expect(result.statusCode).toBe(500);
    expect(errorCode(result)).toBe("INTERNAL_ERROR");
    expect(t.invokeWorker).not.toHaveBeenCalled();
    expect(await t.handler(delivery({ signature: signBody(JSON.stringify(payload()), "") }))).toMatchObject({ statusCode: 500 }); // an empty secret signs nothing
  });

  it("answers 500 when the secret cannot be read, without leaking why", async () => {
    const t = rig({ secretFails: true });
    const result = await t.handler(delivery());
    expect(result.statusCode).toBe(500);
    expect(result.body).not.toContain("SSM");
    expect(result.body).not.toContain("/blastguard");
    expect(t.invokeWorker).not.toHaveBeenCalled();
  });

  it("never logs the secret, the signature, or the payload", async () => {
    const t = rig();
    const good = delivery();
    await t.handler(good);
    await t.handler(delivery({ secret: "wrong-secret" }));
    const text = t.logs.text();
    for (const forbidden of [SECRET, "wrong-secret", String(good.headers["x-hub-signature-256"]), "Add NAT gateways", "octocat", HEAD]) {
      expect(text, forbidden.slice(0, 20)).not.toContain(forbidden);
    }
  });
});

describe("POST /api/webhook: event routing", () => {
  it("answers a ping with 200 (Requirement 2.3), and starts no scan", async () => {
    const t = rig();
    const result = await t.handler(delivery({ event: "ping", body: { zen: "Keep it logically awesome.", hook_id: 1 } }));
    expect(result.statusCode).toBe(200);
    expect(bodyOf(result)).toEqual({ status: "pong" });
    expect(t.invokeWorker).not.toHaveBeenCalled();
  });

  it.each([...SCAN_ACTIONS])("starts a scan for a pull_request %s on an open, non-draft PR, and answers 202 (Requirement 2.4)", async (action) => {
    const t = rig();
    const result = await t.handler(delivery({ body: payload({ action }) }));
    expect(result.statusCode).toBe(202);
    expect(bodyOf(result)).toEqual({ status: "accepted" });
    expect(t.invokeWorker).toHaveBeenCalledTimes(1);
    expect(t.invokeWorker).toHaveBeenCalledWith({ owner: "acme", repo: "shop", number: 42, headSha: HEAD });
  });

  it("covers exactly the four documented actions", () => {
    expect([...SCAN_ACTIONS].sort()).toEqual(["opened", "ready_for_review", "reopened", "synchronize"]);
  });

  it.each(["closed", "edited", "labeled", "unlabeled", "assigned", "review_requested", "converted_to_draft", "locked", "auto_merge_enabled", "", "OPENED"])(
    "ignores a pull_request %j: 200 { status: ignored } and no scan (Requirement 2.5)",
    async (action) => {
      const t = rig();
      const result = await t.handler(delivery({ body: payload({ action }) }));
      expect(result.statusCode).toBe(200);
      expect(bodyOf(result)).toEqual({ status: "ignored" });
      expect(t.invokeWorker).not.toHaveBeenCalled();
    },
  );

  it.each(["opened", "synchronize", "reopened", "ready_for_review"])("ignores a draft PR for %s", async (action) => {
    const t = rig();
    const result = await t.handler(delivery({ body: payload({ action, draft: true }) }));
    expect(bodyOf(result)).toEqual({ status: "ignored" });
    expect(t.invokeWorker).not.toHaveBeenCalled();
  });

  it("ignores a PR that is not open, and scans one whose state is not reported", async () => {
    const t = rig();
    expect(bodyOf(await t.handler(delivery({ body: payload({ state: "closed" }) })))).toEqual({ status: "ignored" });
    const noState = payload();
    delete (noState.pull_request as { state?: string }).state;
    expect((await t.handler(delivery({ body: noState }))).statusCode).toBe(202);
  });

  it.each(["push", "issues", "issue_comment", "pull_request_review", "pull_request_review_comment", "check_run", "star", "unknown"])(
    "ignores a %s event, whatever it holds",
    async (event) => {
      const t = rig();
      const result = await t.handler(delivery({ event, body: payload() }));
      expect(result.statusCode).toBe(200);
      expect(bodyOf(result)).toEqual({ status: "ignored" });
      expect(t.invokeWorker).not.toHaveBeenCalled();
    },
  );

  it("ignores a delivery with no event header", async () => {
    const t = rig();
    const result = await t.handler(delivery({ event: undefined }));
    expect(bodyOf(result)).toEqual({ status: "ignored" });
    expect(t.invokeWorker).not.toHaveBeenCalled();
  });

  it("takes the owner, repo, and commit from the PR itself, and sends the worker nothing else", async () => {
    const t = rig();
    const body = payload({ owner: "Octo-Org", repo: "Widgets.js", number: 9001, sha: "c".repeat(40) });
    await t.handler(delivery({ body: { ...body, extra: { token: "ghp_TOPSECRET" }, sender: { login: "evil" } } }));
    const sent = t.invokeWorker.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent).toEqual({ owner: "Octo-Org", repo: "Widgets.js", number: 9001, headSha: "c".repeat(40) });
    expect(JSON.stringify(sent)).not.toContain("TOPSECRET");
  });

  it("applies ALLOWED_OWNERS: another owner is ignored and costs nothing", async () => {
    const t = rig({ env: { ALLOWED_OWNERS: "octo-org" } });
    expect(bodyOf(await t.handler(delivery({ body: payload({ owner: "acme" }) })))).toEqual({ status: "ignored" });
    expect(t.invokeWorker).not.toHaveBeenCalled();
    expect((await t.handler(delivery({ body: payload({ owner: "Octo-Org" }) }))).statusCode).toBe(202);
  });
});

describe("POST /api/webhook: malformed deliveries", () => {
  it.each([
    ["form-encoded", "application/x-www-form-urlencoded"],
    ["plain text", "text/plain"],
    ["no content type", ""],
    ["XML", "application/xml"],
  ])("answers 400 for a %s content type, with a message that says how to fix the webhook", async (_name, contentType) => {
    const t = rig();
    const result = await t.handler(delivery({ contentType }));
    expect(result.statusCode).toBe(400);
    expect(errorCode(result)).toBe("INVALID_REQUEST");
    expect(JSON.stringify(bodyOf(result))).toContain("application/json");
    expect(t.invokeWorker).not.toHaveBeenCalled();
  });

  it.each(["application/json", "application/json; charset=utf-8", "Application/JSON", "application/json;charset=UTF-8"])("accepts the content type %s", async (contentType) => {
    expect((await rig().handler(delivery({ contentType }))).statusCode).toBe(202);
  });

  it("answers 400, after the signature check, for a body that is not JSON or not a pull request", async () => {
    for (const rawBody of ["not json", "[]", "null", '{"action": "opened"}', JSON.stringify({ action: "opened", pull_request: { number: "7" } })]) {
      const t = rig();
      const result = await t.handler(delivery({ rawBody }));
      expect(result.statusCode, rawBody).toBe(400);
      expect(errorCode(result)).toBe("INVALID_REQUEST");
      expect(result.body).not.toContain("not json"); // the body is never echoed
      expect(t.invokeWorker).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["an owner with a slash", { owner: "acme/evil" }],
    ["an owner of dot-dot", { owner: ".." }],
    ["a repo with a slash", { repo: "a/b" }],
    ["a repo of dot-dot", { repo: ".." }],
    ["a commit that is not 40 hex characters", { sha: "abc123" }],
    ["a PR number of zero", { number: 0 }],
  ])("refuses %s before it can reach a URL", async (_name, over) => {
    const t = rig();
    const result = await t.handler(delivery({ body: payload(over) }));
    expect(result.statusCode).toBe(400);
    expect(t.invokeWorker).not.toHaveBeenCalled();
  });

  it("answers 400 for an over-size delivery, even a correctly signed one", async () => {
    const t = rig();
    const big = JSON.stringify({ ...payload(), pad: "x".repeat(MAX_WEBHOOK_BODY_BYTES) });
    const result = await t.handler(delivery({ rawBody: big }));
    expect(result.statusCode).toBe(400);
    expect(t.invokeWorker).not.toHaveBeenCalled();
  });

  it("answers 404 NOT_FOUND for any method but POST", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const result = await rig().handler(apiEvent({ method, path: "/api/webhook" }));
      expect(result.statusCode).toBe(404);
      expect(errorCode(result)).toBe("NOT_FOUND");
    }
  });

  it("answers 500 when the worker cannot be started, so GitHub shows a failed delivery that can be redelivered", async () => {
    const t = rig({ invokeFails: true });
    const result = await t.handler(delivery());
    expect(result.statusCode).toBe(500);
    expect(errorCode(result)).toBe("INTERNAL_ERROR");
    expect(result.body).not.toContain("arn:aws"); // no account details to the caller
    expect(t.logs.lines.at(-1)).toMatchObject({ event: "request_crashed", status: 500 });
  });

  it("answers within GitHub's 10 seconds because it never waits for the scan", async () => {
    let resolved = false;
    const t = rig();
    t.invokeWorker.mockImplementation(async () => {
      await Promise.resolve();
      resolved = true;
    });
    const result = await t.handler(delivery());
    expect(result.statusCode).toBe(202);
    expect(resolved).toBe(true); // the asynchronous invoke was accepted; nothing waited for the worker's own work
    expect(t.invokeWorker).toHaveBeenCalledTimes(1);
  });
});
