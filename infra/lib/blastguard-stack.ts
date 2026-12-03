/**
 * The BlastGuard stack: everything in one place, on services that cost nothing while idle (architecture.md,
 * section 4): HTTP API, Lambda on ARM64, DynamoDB on demand, and a private S3 bucket behind CloudFront. No VPC,
 * NAT gateway, provisioned capacity, RDS, or always-on compute.
 *
 * Secrets are never in the template. The GitHub token and the webhook secret are SSM `SecureString` parameters
 * the operator creates before deploying (CloudFormation cannot create a SecureString), and the functions get
 * only their names.
 */
import { existsSync } from "node:fs";
import * as path from "node:path";
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import { HttpApi, HttpMethod, HttpStage } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  OriginRequestPolicy,
  PriceClass,
  ResponseHeadersPolicy,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { HttpOrigin, S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { AttributeType, BillingMode, ProjectionType, Table } from "aws-cdk-lib/aws-dynamodb";
import { PolicyStatement, type Role } from "aws-cdk-lib/aws-iam";
import { BlockPublicAccess, Bucket, BucketEncryption } from "aws-cdk-lib/aws-s3";
import { BucketDeployment, Source } from "aws-cdk-lib/aws-s3-deployment";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";
import { HANDLER_FILES, REPO_ROOT, backendFunction } from "./backend-function";

// ---- Settings -------------------------------------------------------------------------------------------

export const DEFAULT_BEDROCK_MODEL_ID = "us.amazon.nova-2-lite-v1:0";
export const DEFAULT_GITHUB_TOKEN_PARAM = "/blastguard/github-token";
export const DEFAULT_WEBHOOK_SECRET_PARAM = "/blastguard/webhook-secret";
/** Written by this stack, with the CloudFront domain, and read by the comment worker. */
export const DASHBOARD_URL_PARAM = "/blastguard/dashboard-url";
export const GSI_NAME = "gsi1";
export const API_THROTTLE = { rateLimit: 5, burstLimit: 10 } as const;

export interface BlastGuardStackProps extends StackProps {
  /** A Bedrock model ID or system inference profile ID that supports the Converse API. */
  readonly bedrockModelId?: string;
  /** SSM `SecureString` holding the GitHub token (Pull requests: read and write, Contents: read). */
  readonly githubTokenParam?: string;
  /** SSM `SecureString` holding the webhook secret. */
  readonly webhookSecretParam?: string;
  /** Owners whose pull requests may be scanned. Empty means any owner. */
  readonly allowedOwners?: readonly string[];
  /** The built dashboard. Defaults to `web/dist`; tests point it at a fixture. */
  readonly webDistPath?: string;
}

const PARAMETER_NAME = /^\/[A-Za-z0-9_.\-/]{1,1010}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const GITHUB_OWNER = /^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/;
const PROFILE_PREFIX = /^(?:us|eu|apac|jp|au|ca|global|us-gov)\.(.+)$/;

function requireParameterName(label: string, value: string): string {
  if (!PARAMETER_NAME.test(value)) {
    throw new Error(`${label} must be an SSM parameter path that starts with "/", such as "/blastguard/github-token". Got "${value}".`);
  }
  return value;
}

/** Reads the CDK context (`-c key=value` or `cdk.json`) into stack props, with the documented defaults. */
export function readContext(get: (key: string) => unknown): Required<Omit<BlastGuardStackProps, keyof StackProps | "webDistPath">> {
  const text = (key: string, fallback: string): string => {
    const value = get(key);
    return value === undefined || value === "" ? fallback : String(value);
  };
  const owners = get("allowedOwners");
  const list = Array.isArray(owners) ? owners.map(String) : String(owners ?? "").split(",");
  return {
    bedrockModelId: text("bedrockModelId", DEFAULT_BEDROCK_MODEL_ID),
    githubTokenParam: text("githubTokenParam", DEFAULT_GITHUB_TOKEN_PARAM),
    webhookSecretParam: text("webhookSecretParam", DEFAULT_WEBHOOK_SECRET_PARAM),
    allowedOwners: list.map((owner) => owner.trim()).filter((owner) => owner !== ""),
  };
}

export class BlastGuardStack extends Stack {
  readonly table: Table;
  /** Undefined when the stack is synthesized with `-c skipCloudFront=true`. */
  readonly distributionDomainName: string | undefined;

  constructor(scope: Construct, id: string, props: BlastGuardStackProps = {}) {
    const { bedrockModelId = DEFAULT_BEDROCK_MODEL_ID, githubTokenParam = DEFAULT_GITHUB_TOKEN_PARAM, webhookSecretParam = DEFAULT_WEBHOOK_SECRET_PARAM, allowedOwners = [], webDistPath, ...stackProps } = props;
    super(scope, id, { description: "BlastGuard: self-hosted PR Blast Radius & Cloud Cost Guard", ...stackProps });

    // `-c skipCloudFront=true` deploys the API, functions, and table without the CloudFront distribution, for an
    // account that cannot create distributions yet. The dashboard is then served elsewhere and proxies /api/*.
    const skipCloudFront = this.node.tryGetContext('skipCloudFront') === 'true';

    // `-c maxMemoryMb=512` caps every function's memory, for a new account whose Lambda limit is below the design's
    // 1769 MB (one full vCPU). Less memory means less CPU, so scans run slower. Unset means the design's sizes.
    const memoryCap = this.node.tryGetContext("maxMemoryMb");
    const maxMemoryMb = memoryCap === undefined || memoryCap === "" ? undefined : Number(memoryCap);
    if (maxMemoryMb !== undefined && (!Number.isInteger(maxMemoryMb) || maxMemoryMb < 128 || maxMemoryMb > 10240)) {
      throw new Error(`maxMemoryMb must be a whole number of MB from 128 to 10240, such as 512. Got "${String(memoryCap)}".`);
    }
    const memory = (designMb: number): number => (maxMemoryMb === undefined ? designMb : Math.min(designMb, maxMemoryMb));

    // Fail before anything is created, with a message that says what to do.
    requireParameterName("githubTokenParam", githubTokenParam);
    requireParameterName("webhookSecretParam", webhookSecretParam);
    if (!MODEL_ID.test(bedrockModelId)) {
      throw new Error(`bedrockModelId must be a Bedrock model ID or inference profile ID such as "${DEFAULT_BEDROCK_MODEL_ID}". Got "${bedrockModelId}".`);
    }
    for (const owner of allowedOwners) {
      if (owner.length > 39 || !GITHUB_OWNER.test(owner)) throw new Error(`allowedOwners must be GitHub user or organization names. Got "${owner}".`);
    }
    const webDist = webDistPath ?? path.join(REPO_ROOT, "web", "dist");
    // Only the bucket deployment reads web/dist, so a stack without CloudFront does not need it built.
    if (!skipCloudFront && !existsSync(path.join(webDist, "index.html"))) {
      throw new Error(`The dashboard has not been built: ${path.join(webDist, "index.html")} does not exist. Run "npm run build -w web" and synth again.`);
    }

    // ---- Data -----------------------------------------------------------------------------------------

    this.table = new Table(this, "Scans", {
      partitionKey: { name: "pk", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expiresAt",
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // The sparse index of public scans. `ALL` projects `result`, so history reads each scan straight from the
    // index instead of fetching it from the table afterwards.
    this.table.addGlobalSecondaryIndex({
      indexName: GSI_NAME,
      partitionKey: { name: "gsi1pk", type: AttributeType.STRING },
      sortKey: { name: "gsi1sk", type: AttributeType.STRING },
      projectionType: ProjectionType.ALL,
    });

    const parameterArn = (name: string): string => this.formatArn({ service: "ssm", resource: "parameter", resourceName: name.replace(/^\//, "") });
    const tokenArn = parameterArn(githubTokenParam);
    const secretArn = parameterArn(webhookSecretParam);
    const dashboardArn = parameterArn(DASHBOARD_URL_PARAM);

    // ---- Functions --------------------------------------------------------------------------------------

    const owners = allowedOwners.map((owner) => owner.toLowerCase()).join(",");
    const common = {
      TABLE_NAME: this.table.tableName,
      BEDROCK_MODEL_ID: bedrockModelId,
      GITHUB_TOKEN_PARAM: githubTokenParam,
      DASHBOARD_URL_PARAM,
    };

    const analyze = backendFunction(this, "AnalyzePr", {
      entry: HANDLER_FILES.analyzePr,
      description: "BlastGuard: POST /api/analyze-pr",
      memorySize: memory(1769),
      timeout: Duration.seconds(29),
      environment: { ...common, ALLOWED_OWNERS: owners, SCAN_BUDGET_MS: "25000" },
    });
    const history = backendFunction(this, "History", {
      entry: HANDLER_FILES.history,
      description: "BlastGuard: GET /api/history",
      memorySize: memory(256),
      timeout: Duration.seconds(5),
      environment: { TABLE_NAME: this.table.tableName },
    });
    const worker = backendFunction(this, "CommentWorker", {
      entry: HANDLER_FILES.commentWorker,
      description: "BlastGuard: scans a pull request and comments on it (asynchronous)",
      memorySize: memory(1769),
      timeout: Duration.seconds(120),
      environment: { ...common, SCAN_BUDGET_MS: "110000" },
    });
    const webhook = backendFunction(this, "Webhook", {
      entry: HANDLER_FILES.webhook,
      description: "BlastGuard: POST /api/webhook",
      memorySize: memory(256),
      timeout: Duration.seconds(10),
      environment: { WEBHOOK_SECRET_PARAM: webhookSecretParam, WORKER_FUNCTION_NAME: worker.function.functionName, ALLOWED_OWNERS: owners },
    });
    // One retry. Every write the worker makes is safe to repeat.
    worker.function.configureAsyncInvoke({ retryAttempts: 1, maxEventAge: Duration.hours(1) });

    // ---- Permissions: each function gets only what its route needs ---------------------------------------

    const readParameters = (role: Role, ...arns: string[]): void => {
      role.addToPolicy(new PolicyStatement({ sid: "ReadParameters", actions: ["ssm:GetParameter"], resources: arns }));
    };
    const invokeModel = (role: Role): void => {
      role.addToPolicy(new PolicyStatement({ sid: "InvokeModel", actions: ["bedrock:InvokeModel"], resources: this.modelArns(bedrockModelId) }));
    };

    readParameters(analyze.role, tokenArn);
    invokeModel(analyze.role);
    analyze.role.addToPolicy(new PolicyStatement({ sid: "ReadWriteScans", actions: ["dynamodb:GetItem", "dynamodb:PutItem"], resources: [this.table.tableArn] }));

    readParameters(worker.role, tokenArn, dashboardArn);
    invokeModel(worker.role);
    worker.role.addToPolicy(new PolicyStatement({ sid: "ReadWriteScans", actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"], resources: [this.table.tableArn] }));

    // History reads one index and nothing else.
    history.role.addToPolicy(new PolicyStatement({ sid: "QueryPublicScans", actions: ["dynamodb:Query"], resources: [`${this.table.tableArn}/index/${GSI_NAME}`] }));

    readParameters(webhook.role, secretArn);
    worker.function.grantInvoke(webhook.role);

    // ---- The HTTP API -------------------------------------------------------------------------------------

    const api = new HttpApi(this, "Api", { apiName: "blastguard", description: "BlastGuard HTTP API", createDefaultStage: false });
    // The `$default` stage, so its URL has no stage prefix: https://{api-id}.execute-api.{region}.amazonaws.com/
    const stage = new HttpStage(this, "DefaultStage", { httpApi: api, autoDeploy: true, throttle: { ...API_THROTTLE } });
    api.addRoutes({ path: "/api/analyze-pr", methods: [HttpMethod.POST], integration: new HttpLambdaIntegration("AnalyzeIntegration", analyze.function) });
    api.addRoutes({ path: "/api/webhook", methods: [HttpMethod.POST], integration: new HttpLambdaIntegration("WebhookIntegration", webhook.function) });
    api.addRoutes({ path: "/api/history", methods: [HttpMethod.GET], integration: new HttpLambdaIntegration("HistoryIntegration", history.function) });

    // ---- The dashboard: a private bucket behind CloudFront -------------------------------------------------

    const bucket = new Bucket(this, "Dashboard", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true, // the contents are rebuilt from web/dist on every deploy
    });

    // Without CloudFront the webhook goes straight to the API.
    let webhookUrl = `${stage.url}api/webhook`;

    if (!skipCloudFront) {
      const distribution = new Distribution(this, "Distribution", {
        comment: "BlastGuard dashboard and API",
        defaultRootObject: "index.html",
        priceClass: PriceClass.PRICE_CLASS_100,
        defaultBehavior: {
          origin: S3BucketOrigin.withOriginAccessControl(bucket),
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy: ResponseHeadersPolicy.SECURITY_HEADERS,
          compress: true,
        },
        additionalBehaviors: {
          "/api/*": {
            origin: new HttpOrigin(`${api.apiId}.execute-api.${this.region}.${this.urlSuffix}`),
            // A webhook is a POST: a redirect from http to https would drop it, so plain http is refused outright.
            viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
            allowedMethods: AllowedMethods.ALLOW_ALL,
            cachePolicy: CachePolicy.CACHING_DISABLED,
            originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          },
        },
        // No custom error responses: they would rewrite the API's own 4xx and 5xx answers.
      });
      this.distributionDomainName = distribution.distributionDomainName;

      new BucketDeployment(this, "DashboardFiles", {
        sources: [Source.asset(webDist)],
        destinationBucket: bucket,
        distribution,
        distributionPaths: ["/*"],
      });

      // The worker reads this at run time. Passing the domain through an environment variable instead would make
      // the function depend on CloudFront, which depends on the API, which depends on the function. Without
      // CloudFront the parameter is not created, and the worker posts its comments without the dashboard link.
      new StringParameter(this, "DashboardUrl", {
        parameterName: DASHBOARD_URL_PARAM,
        stringValue: `https://${distribution.distributionDomainName}`,
        description: "BlastGuard dashboard URL, linked from pull request comments",
      });

      new CfnOutput(this, "DashboardUrlOutput", { key: "DashboardUrl", value: `https://${distribution.distributionDomainName}`, description: "Open this to use the dashboard" });
      webhookUrl = `https://${distribution.distributionDomainName}/api/webhook`;
    }

    // ---- Outputs, with or without CloudFront ------------------------------------------------------------

    new CfnOutput(this, "ApiUrlOutput", { key: "ApiUrl", value: stage.url, description: "API Gateway base URL; the routes are under /api/" });
    new CfnOutput(this, "WebhookUrlOutput", { key: "WebhookUrl", value: webhookUrl, description: "Payload URL for the GitHub webhook (content type application/json)" });
    new CfnOutput(this, "TableNameOutput", { key: "TableName", value: this.table.tableName, description: "DynamoDB table holding scans" });
  }

  /**
   * The ARNs `bedrock:InvokeModel` needs for a model. A system inference profile (`us.amazon.nova-2-lite-v1:0`)
   * needs the profile itself, which belongs to this account and region, and the foundation model it routes to,
   * which may be served from any region the profile covers.
   */
  private modelArns(modelId: string): string[] {
    const profile = PROFILE_PREFIX.exec(modelId);
    if (profile === null) return [`arn:${this.partition}:bedrock:${this.region}::foundation-model/${modelId}`];
    return [
      this.formatArn({ service: "bedrock", resource: "inference-profile", resourceName: modelId }),
      `arn:${this.partition}:bedrock:*::foundation-model/${profile[1] as string}`,
    ];
  }
}
