/** Builds the stack the way the tests need it, and reads a synthesized template. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { BlastGuardStack, type BlastGuardStackProps } from "../lib/blastguard-stack";

/** A stand-in for `web/dist`, so a test does not depend on the dashboard having been built. */
export function fakeWebDist(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "blastguard-web-"));
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>BlastGuard</title>");
  writeFileSync(path.join(dir, "assets", "app.js"), "console.log('dashboard');");
  return { path: dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export const ACCOUNT = "123456789012";
export const REGION = "us-east-1";

/**
 * Builds the stack for an account and region (so every ARN is plain text) with esbuild bundling switched off:
 * CDK's own `aws:cdk:bundling-stacks` context lists the stacks to bundle, and an empty list bundles none.
 * The real bundles are built and run by bundle.test.ts and by `cdk synth`.
 */
export function buildStack(webDist: string, props: BlastGuardStackProps = {}, context: Record<string, unknown> = {}): { stack: BlastGuardStack; template: Template } {
  const app = new App({ context: { "aws:cdk:bundling-stacks": [], "@aws-cdk/core:enablePartitionLiterals": true, ...context } });
  const stack = new BlastGuardStack(app, "BlastGuard", { env: { account: ACCOUNT, region: REGION }, webDistPath: webDist, ...props });
  return { stack, template: Template.fromStack(stack) };
}

export interface TemplateResource {
  readonly Type: string;
  readonly Properties?: Record<string, any>;
  readonly DeletionPolicy?: string;
  readonly UpdateReplacePolicy?: string;
}
export type Resources = Record<string, TemplateResource>;

/** The four BlastGuard functions, by the description each is given, keyed by route. */
export const FUNCTION_DESCRIPTIONS = {
  analyze: "BlastGuard: POST /api/analyze-pr",
  history: "BlastGuard: GET /api/history",
  webhook: "BlastGuard: POST /api/webhook",
  worker: "BlastGuard: scans a pull request and comments on it (asynchronous)",
} as const;

export interface FunctionInfo {
  readonly logicalId: string;
  readonly properties: Record<string, any>;
  readonly roleLogicalId: string;
}

export function blastGuardFunctions(template: Template): Record<keyof typeof FUNCTION_DESCRIPTIONS, FunctionInfo> {
  const functions = template.findResources("AWS::Lambda::Function") as Resources;
  const out: Partial<Record<keyof typeof FUNCTION_DESCRIPTIONS, FunctionInfo>> = {};
  for (const [name, description] of Object.entries(FUNCTION_DESCRIPTIONS) as Array<[keyof typeof FUNCTION_DESCRIPTIONS, string]>) {
    const matches = Object.entries(functions).filter(([, fn]) => fn.Properties?.["Description"] === description);
    if (matches.length !== 1) throw new Error(`expected exactly one function described "${description}", found ${matches.length}`);
    const [logicalId, fn] = matches[0] as [string, TemplateResource];
    out[name] = { logicalId, properties: fn.Properties ?? {}, roleLogicalId: fn.Properties?.["Role"]?.["Fn::GetAtt"]?.[0] };
  }
  return out as Record<keyof typeof FUNCTION_DESCRIPTIONS, FunctionInfo>;
}

export interface Statement {
  readonly Effect: string;
  readonly Action: string | string[];
  readonly Resource: unknown;
  readonly Sid?: string;
  readonly Condition?: unknown;
}

export const actionsOf = (statement: Statement): string[] => (Array.isArray(statement.Action) ? statement.Action : [statement.Action]);
export const resourcesOf = (statement: Statement): unknown[] => (Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource]);

/** Every IAM statement attached to a role by an inline policy. */
export function statementsFor(template: Template, roleLogicalId: string): Statement[] {
  const policies = template.findResources("AWS::IAM::Policy") as Resources;
  return Object.values(policies)
    .filter((policy) => (policy.Properties?.["Roles"] as Array<{ Ref?: string }> | undefined)?.some((role) => role.Ref === roleLogicalId))
    .flatMap((policy) => policy.Properties?.["PolicyDocument"]?.["Statement"] as Statement[]);
}

/** The statements of one role, as `action -> resources` text, ignoring logging. */
export function permissionsOf(template: Template, fn: FunctionInfo): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const statement of statementsFor(template, fn.roleLogicalId)) {
    for (const action of actionsOf(statement)) {
      if (action.startsWith("logs:")) continue;
      out[action] = [...(out[action] ?? []), ...resourcesOf(statement).map((resource) => JSON.stringify(resource))];
    }
  }
  return out;
}
