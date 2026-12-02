/**
 * One place that decides how every BlastGuard Lambda function is built and run: ARM64, Node.js 24.x, a single
 * CommonJS file bundled with esbuild, the AWS SDK v3 left to the runtime, and a log group that keeps two weeks.
 *
 * The entry files are in `backend/`. `infra/` refers to them by path so esbuild can bundle them, and imports
 * nothing else from there (architecture.md, section 4).
 */
import * as path from "node:path";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import { Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Architecture, Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat, type BundlingOptions } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";

export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const HANDLERS_DIR = path.join(REPO_ROOT, "backend", "src", "handlers");

/** The four functions, and the file each one is built from. */
export const HANDLER_FILES = {
  analyzePr: "analyze-pr.ts",
  history: "history.ts",
  webhook: "webhook.ts",
  commentWorker: "comment-worker.ts",
} as const;

/**
 * The AWS SDK v3 is part of the Node.js 24 Lambda runtime, so it is not bundled: that keeps each package small
 * and the SDK patched by AWS. Everything else the handlers import, including the TypeScript compiler API the
 * AST engine parses with, is bundled into the one file.
 */
export const BUNDLED_EXTERNALS: readonly string[] = ["@aws-sdk/*"];
export const BUNDLE_TARGET = "node24";
/** Minified: the TypeScript compiler API alone is about 9 MB of source, and a smaller file starts faster. */
export const BUNDLE_MINIFY = true;

export const BUNDLING: BundlingOptions = {
  format: OutputFormat.CJS,
  target: BUNDLE_TARGET,
  minify: BUNDLE_MINIFY,
  sourceMap: false,
  externalModules: [...BUNDLED_EXTERNALS],
};

export interface BackendFunctionProps {
  readonly entry: (typeof HANDLER_FILES)[keyof typeof HANDLER_FILES];
  readonly description: string;
  readonly memorySize: number;
  readonly timeout: Duration;
  readonly environment: Readonly<Record<string, string>>;
}

export interface BackendFunction {
  readonly function: NodejsFunction;
  readonly logGroup: LogGroup;
  readonly role: Role;
}

export function backendFunction(scope: Construct, id: string, props: BackendFunctionProps): BackendFunction {
  const logGroup = new LogGroup(scope, `${id}Logs`, { retention: RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY });

  // An explicit role, so nothing is granted but what the stack adds. The default role carries the AWS managed
  // policy AWSLambdaBasicExecutionRole, which allows creating log groups anywhere in the account.
  const role = new Role(scope, `${id}Role`, {
    assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
    description: `Execution role of BlastGuard ${props.entry}`,
  });
  logGroup.grantWrite(role);

  const fn = new NodejsFunction(scope, id, {
    entry: path.join(HANDLERS_DIR, props.entry),
    handler: "handler",
    runtime: Runtime.NODEJS_24_X,
    architecture: Architecture.ARM_64,
    memorySize: props.memorySize,
    timeout: props.timeout,
    environment: { ...props.environment },
    description: props.description,
    role,
    logGroup,
    projectRoot: REPO_ROOT,
    depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
    bundling: BUNDLING,
  });
  return { function: fn, logGroup, role };
}
