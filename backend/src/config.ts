/**
 * Runtime configuration: environment variables parsed with Zod, and the `Secret` wrapper for values that must
 * never be logged. Nothing here imports an AWS SDK client, so any function can read its configuration without
 * loading services it does not use. The SSM loader is in secrets.ts.
 *
 * Secrets (architecture.md, section 4): the GitHub token and the webhook secret live only in SSM. They are
 * read at run time, held in a `Secret` that prints as `[REDACTED]`, and never appear in an error message
 * or a log line.
 */
import { inspect } from "node:util";
import { z } from "zod";
import { DEFAULT_BEDROCK_MODEL_ID } from "./model.js";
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
  /** Holds the dashboard URL (the CloudFront domain, which the functions cannot be given directly without a dependency cycle). */
  DASHBOARD_URL_PARAM: ParameterName.default("/blastguard/dashboard-url"),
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
  readonly dashboardUrlParam: string;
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
    dashboardUrlParam: value.DASHBOARD_URL_PARAM,
    allowedOwners: ownerList(value.ALLOWED_OWNERS),
    scanBudgetMs: value.SCAN_BUDGET_MS,
  };
}

const WebhookEnvSchema = z.object({
  WEBHOOK_SECRET_PARAM: ParameterName.default("/blastguard/webhook-secret"),
  /** Name of the comment-worker function the webhook invokes asynchronously. */
  WORKER_FUNCTION_NAME: z.string().min(1).max(140),
  ALLOWED_OWNERS: z.string().max(4000).optional(),
});

export interface WebhookConfig {
  readonly webhookSecretParam: string;
  readonly workerFunctionName: string;
  /** Lowercased. Empty means any owner. */
  readonly allowedOwners: readonly string[];
}

/** The webhook function needs no table and no model, so it has its own, smaller, configuration. */
export function loadWebhookConfig(env: Readonly<Record<string, string | undefined>> = process.env): WebhookConfig {
  const parsed = WebhookEnvSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "environment")))].sort();
    throw new AppError("INTERNAL_ERROR", `Invalid configuration: ${names.join(", ")}`);
  }
  return {
    webhookSecretParam: parsed.data.WEBHOOK_SECRET_PARAM,
    workerFunctionName: parsed.data.WORKER_FUNCTION_NAME,
    allowedOwners: ownerList(parsed.data.ALLOWED_OWNERS),
  };
}

/** True when `allowedOwners` is empty (any owner) or contains the owner, ignoring case. */
export function isOwnerAllowed(allowedOwners: readonly string[], owner: string): boolean {
  return allowedOwners.length === 0 || allowedOwners.includes(owner.toLowerCase());
}

/** Looks up a secret by SSM parameter name. See `createSecretLoader` in secrets.ts. */
export interface SecretLoader {
  /** The parameter's value, or `undefined` when the parameter does not exist. Cached after the first read. */
  get(name: string): Promise<Secret | undefined>;
}

const HistoryEnvSchema = z.object({ TABLE_NAME: z.string().min(3).max(255) });

export interface HistoryConfig {
  readonly tableName: string;
}

/** The history function reads one table and needs nothing else. */
export function loadHistoryConfig(env: Readonly<Record<string, string | undefined>> = process.env): HistoryConfig {
  const parsed = HistoryEnvSchema.safeParse(env);
  if (!parsed.success) throw new AppError("INTERNAL_ERROR", "Invalid configuration: TABLE_NAME");
  return { tableName: parsed.data.TABLE_NAME };
}