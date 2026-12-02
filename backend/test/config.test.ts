import { format, inspect } from "node:util";
import { GetParameterCommand } from "@aws-sdk/client-ssm";
import { describe, expect, it } from "vitest";
import { DEFAULT_BEDROCK_MODEL_ID } from "../src/bedrock/summarize.js";
import { Secret, isOwnerAllowed, loadConfig } from "../src/config.js";
import { createSecretLoader, type ParameterReader } from "../src/secrets.js";
import { AppError } from "../src/errors.js";

const ENV = { TABLE_NAME: "blastguard-scans" };

describe("loadConfig", () => {
  it("applies the documented defaults", () => {
    expect(loadConfig(ENV)).toEqual({
      tableName: "blastguard-scans",
      bedrockModelId: DEFAULT_BEDROCK_MODEL_ID,
      githubTokenParam: "/blastguard/github-token",
      webhookSecretParam: "/blastguard/webhook-secret",
      dashboardUrlParam: "/blastguard/dashboard-url",
      allowedOwners: [],
      scanBudgetMs: 25_000,
    });
    expect(DEFAULT_BEDROCK_MODEL_ID).toBe("us.amazon.nova-2-lite-v1:0");
  });

  it("reads every variable", () => {
    expect(
      loadConfig({
        TABLE_NAME: "scans",
        BEDROCK_MODEL_ID: "amazon.nova-pro-v1:0",
        GITHUB_TOKEN_PARAM: "/prod/gh",
        WEBHOOK_SECRET_PARAM: "/prod/hook",
        ALLOWED_OWNERS: "Acme, octo-org ,,  ",
        SCAN_BUDGET_MS: "100000",
      }),
    ).toEqual({
      tableName: "scans",
      bedrockModelId: "amazon.nova-pro-v1:0",
      githubTokenParam: "/prod/gh",
      webhookSecretParam: "/prod/hook",
      dashboardUrlParam: "/blastguard/dashboard-url",
      allowedOwners: ["acme", "octo-org"],
      scanBudgetMs: 100_000,
    });
  });

  it.each([
    ["a missing table name", {}, "TABLE_NAME"],
    ["a table name that is too short", { TABLE_NAME: "ab" }, "TABLE_NAME"],
    ["a parameter name that is not a path", { ...ENV, GITHUB_TOKEN_PARAM: "github-token" }, "GITHUB_TOKEN_PARAM"],
    ["a parameter name with a traversal-like space", { ...ENV, WEBHOOK_SECRET_PARAM: "/a b" }, "WEBHOOK_SECRET_PARAM"],
    ["a budget below one second", { ...ENV, SCAN_BUDGET_MS: "10" }, "SCAN_BUDGET_MS"],
    ["a budget that is not a number", { ...ENV, SCAN_BUDGET_MS: "soon" }, "SCAN_BUDGET_MS"],
    ["an empty model ID", { ...ENV, BEDROCK_MODEL_ID: "" }, "BEDROCK_MODEL_ID"],
  ])("rejects %s, naming the variable and nothing else", (_name, env, variable) => {
    const failure = (() => {
      try {
        loadConfig(env);
      } catch (cause) {
        return cause;
      }
    })();
    expect(failure).toBeInstanceOf(AppError);
    expect(failure).toMatchObject({ code: "INTERNAL_ERROR", message: `Invalid configuration: ${variable}` });
  });

  it("never prints a value in the error", () => {
    const failure = (() => {
      try {
        loadConfig({ ...ENV, SCAN_BUDGET_MS: "hunter2-secret", GITHUB_TOKEN_PARAM: "ghp_leaky value" });
      } catch (cause) {
        return cause as Error;
      }
    })();
    expect(failure?.message).not.toContain("hunter2");
    expect(failure?.message).not.toContain("ghp_leaky");
    expect(failure?.message).toBe("Invalid configuration: GITHUB_TOKEN_PARAM, SCAN_BUDGET_MS");
  });
});

describe("isOwnerAllowed", () => {
  it("allows any owner when the list is empty, and otherwise only listed owners, ignoring case", () => {
    expect(isOwnerAllowed([], "anyone")).toBe(true);
    expect(isOwnerAllowed(["acme"], "ACME")).toBe(true);
    expect(isOwnerAllowed(["acme", "octo"], "Octo")).toBe(true);
    expect(isOwnerAllowed(["acme"], "acme-evil")).toBe(false);
    expect(isOwnerAllowed(["acme"], "")).toBe(false);
  });
});

describe("Secret", () => {
  const secret = new Secret("ghp_SUPERSECRET");

  it("reveals its value only on request", () => {
    expect(secret.reveal()).toBe("ghp_SUPERSECRET");
  });

  it("prints as [REDACTED] however it is turned into text", () => {
    const outputs = [
      String(secret),
      `${secret}`,
      JSON.stringify(secret),
      JSON.stringify({ token: secret, nested: [{ secret }] }),
      inspect(secret),
      inspect({ deep: { deeper: { secret } } }, { depth: 10 }),
      format("%s %j %o %O", secret, secret, secret, secret),
      [secret].join(","),
    ];
    for (const output of outputs) {
      expect(output).not.toContain("SUPERSECRET");
      expect(output).toContain("[REDACTED]");
    }
    expect(Object.keys(secret)).toEqual([]);
    expect(JSON.stringify(Object.getOwnPropertyNames(secret))).not.toContain("SUPERSECRET");
  });
});

/** An SSM client that answers from `values`, throws `ParameterNotFound` for the rest, and counts requests. */
function fakeSsm(values: Record<string, string>, failures: Array<Error | undefined> = []) {
  const requests: Array<{ name: string | undefined; decrypt: boolean | undefined }> = [];
  const reader: ParameterReader = {
    async send(command: GetParameterCommand) {
      requests.push({ name: command.input.Name, decrypt: command.input.WithDecryption });
      const failure = failures.shift();
      if (failure !== undefined) throw failure;
      const value = values[command.input.Name ?? ""];
      if (value === undefined) throw Object.assign(new Error("Parameter not found"), { name: "ParameterNotFound" });
      return { Parameter: { Value: value } };
    },
  };
  return { reader, requests };
}

describe("createSecretLoader", () => {
  it("reads a SecureString with decryption and returns a redacted Secret", async () => {
    const { reader, requests } = fakeSsm({ "/blastguard/webhook-secret": "s3cret" });
    const secret = await createSecretLoader(reader).get("/blastguard/webhook-secret");
    expect(secret?.reveal()).toBe("s3cret");
    expect(String(secret)).toBe("[REDACTED]");
    expect(requests).toEqual([{ name: "/blastguard/webhook-secret", decrypt: true }]);
  });

  it("calls SSM once per parameter for the life of the container", async () => {
    const { reader, requests } = fakeSsm({ "/a": "1", "/b": "2" });
    const loader = createSecretLoader(reader);
    for (let i = 0; i < 5; i++) {
      expect((await loader.get("/a"))?.reveal()).toBe("1");
      expect((await loader.get("/b"))?.reveal()).toBe("2");
    }
    expect(requests.map((r) => r.name)).toEqual(["/a", "/b"]);
  });

  it("shares one request between concurrent first reads", async () => {
    const { reader, requests } = fakeSsm({ "/a": "1" });
    const loader = createSecretLoader(reader);
    const all = await Promise.all(Array.from({ length: 10 }, () => loader.get("/a")));
    expect(all.every((s) => s?.reveal() === "1")).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("treats a parameter that does not exist, or is empty, as absent, and remembers that", async () => {
    const { reader, requests } = fakeSsm({ "/empty": "" });
    const loader = createSecretLoader(reader);
    expect(await loader.get("/missing")).toBeUndefined();
    expect(await loader.get("/missing")).toBeUndefined();
    expect(await loader.get("/empty")).toBeUndefined();
    expect(requests.map((r) => r.name)).toEqual(["/missing", "/empty"]);
  });

  it("does not cache a failure: the next call tries again", async () => {
    const { reader, requests } = fakeSsm({ "/a": "1" }, [Object.assign(new Error("throttled"), { name: "ThrottlingException" })]);
    const loader = createSecretLoader(reader);
    await expect(loader.get("/a")).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect((await loader.get("/a"))?.reveal()).toBe("1");
    expect(requests).toHaveLength(2);
  });

  it("names the parameter in a failure but never echoes the SDK's message or any value", async () => {
    const leaky = Object.assign(new Error("AccessDenied for token ghp_LEAKED on /a"), { name: "AccessDeniedException" });
    const { reader } = fakeSsm({}, [leaky]);
    const failure = (await createSecretLoader(reader).get("/a").catch((cause: unknown) => cause)) as AppError;
    expect(failure.message).toBe("Could not read the SSM parameter /a.");
    expect(failure.message).not.toContain("LEAKED");
    expect(failure.cause).toBeUndefined();
    expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure))).not.toContain("LEAKED");
  });
});
