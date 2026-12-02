/**
 * Runtime configuration: environment variables parsed with Zod, and SSM `SecureString` secrets loaded
 * lazily and cached for the life of the container.
 *
 * Secrets (architecture.md, section 4): the GitHub token and the webhook secret live only in SSM. They are
 * read at run time, held in a `Secret` that prints as `[REDACTED]`, and never appear in an error message
 * or a log line.
 */
import { GetParameterCommand } from "@aws-sdk/client-ssm";
import { inspect } from "node:util";
import { z } from "zod";
import { DEFAULT_BEDROCK_MODEL_ID } from "./bedrock/summarize.js";
import { AppError } from "./errors.js";

// ---- Secrets ---------------------------------------------------------------------------------------

const REDACTED = "[REDACTED]";

/** A value that must never be logged. Only `reveal()` returns it; every other way of printing it does not. */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}

// ---- Environment ---------------------------------------------------------------------------------------

/** `acme, Octo-Org` becomes `["acme", "octo-org"]`. An empty value means "any owner". */
function ownerList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((owner) => owner.trim().toLowerCase())
    .filter((owner) => owner !== "");
}

const ParameterName = z.string().regex(/^\/[A-Za-z0-9_.\-/]{1,1010}$/, "must be an SSM parameter path starting with /");

const EnvSchema = z.object({
  /** DynamoDB table holding scans. */
  TABLE_NAME: z.string().min(3).max(255),
  BEDROCK_MODEL_ID: z.string().min(1).max(200).default(DEFAULT_BEDROCK_MODEL_ID),
  GITHUB_TOKEN_PARAM: ParameterName.default("/blastguard/github-token"),
  WEBHOOK_SECRET_PARAM: ParameterName.default("/blastguard/webhook-secret"),
  /** Comma-separated owners the public API may scan. Empty or unset means any owner. */
  ALLOWED_OWNERS: z.string().max(4000).optional(),
  /** Time budget for one scan in milliseconds. The analyze function has 29 s, so the default leaves headroom. */
  SCAN_BUDGET_MS: z.coerce.number().int().min(1000).max(900_000).default(25_000),
});

export interface Config {
  readonly tableName: string;
  readonly bedrockModelId: string;
  readonly githubTokenParam: string;
  readonly webhookSecretParam: string;
  /** Lowercased. Empty means any owner. */
  readonly allowedOwners: readonly string[];
  readonly scanBudgetMs: number;
}

/**
 * Parses the environment. A bad value names the variable but never prints it, because a variable can hold a
 * secret-adjacent value. Throws `INTERNAL_ERROR`: a misconfigured function is an operator problem, not a caller's.
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>> = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "environment")))].sort();
    throw new AppError("INTERNAL_ERROR", `Invalid configuration: ${names.join(", ")}`);
  }
  const value = parsed.data;
  return {
    tableName: value.TABLE_NAME,
    bedrockModelId: value.BEDROCK_MODEL_ID,
    githubTokenParam: value.GITHUB_TOKEN_PARAM,
    webhookSecretParam: value.WEBHOOK_SECRET_PARAM,
    allowedOwners: ownerList(value.ALLOWED_OWNERS),
    scanBudgetMs: value.SCAN_BUDGET_MS,
  };
}

/** True when `allowedOwners` is empty (any owner) or contains the owner, ignoring case. */
export function isOwnerAllowed(allowedOwners: readonly string[], owner: string): boolean {
  return allowedOwners.length === 0 || allowedOwners.includes(owner.toLowerCase());
}

// ---- SSM SecureString loader -----------------------------------------------------------------------------

export interface SecretLoader {
  /** The parameter's value, or `undefined` when the parameter does not exist. Cached after the first read. */
  get(name: string): Promise<Secret | undefined>;
}

/** The part of `SSMClient` the loader uses, so tests can pass a fake. */
export interface ParameterReader {
  send(command: GetParameterCommand): Promise<{ readonly Parameter?: { readonly Value?: string | undefined } | undefined }>;
}

/**
 * Reads SecureString parameters on first use and keeps them for the life of the container, so a warm Lambda
 * calls SSM once per parameter. A failed read is not cached, so the next request tries again. Concurrent
 * first reads share one request. A parameter that does not exist is cached as absent.
 */
export function createSecretLoader(client: ParameterReader): SecretLoader {
  const cache = new Map<string, Promise<Secret | undefined>>();

  async function read(name: string): Promise<Secret | undefined> {
    try {
      const output = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      const value = output.Parameter?.Value;
      return value === undefined || value === "" ? undefined : new Secret(value);
    } catch (cause) {
      if (cause instanceof Error && cause.name === "ParameterNotFound") return undefined;
      // Name the parameter, never the value, and do not forward the SDK error: it can echo request details.
      throw new AppError("INTERNAL_ERROR", `Could not read the SSM parameter ${name}.`);
    }
  }

  return {
    get(name) {
      let pending = cache.get(name);
      if (pending === undefined) {
        pending = read(name);
        cache.set(name, pending);
        pending.catch(() => cache.delete(name));
      }
      return pending;
    },
  };
}
