import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Match, type Template } from "aws-cdk-lib/assertions";
import { API_THROTTLE, DASHBOARD_URL_PARAM, DEFAULT_BEDROCK_MODEL_ID, DEFAULT_GITHUB_TOKEN_PARAM, DEFAULT_WEBHOOK_SECRET_PARAM, GSI_NAME, readContext } from "../lib/blastguard-stack";
import { ACCOUNT, FUNCTION_DESCRIPTIONS, REGION, actionsOf, blastGuardFunctions, buildStack, fakeWebDist, permissionsOf, resourcesOf, statementsFor, type Resources } from "./helpers";

// CloudFront managed policy IDs, from the AWS documentation.
const CACHING_OPTIMIZED = "658327ea-f89d-4fab-a63d-7e88639e58f6";
const CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
const ALL_VIEWER_EXCEPT_HOST_HEADER = "b689b0a8-53d0-40ab-baf2-68738e2966ac";
const SECURITY_HEADERS = "67f7725c-6f97-4210-82d7-5512b31e9d03";
/** The `$default` stage's URL: no stage prefix, so the routes sit right under it at /api/. */
const API_URL = /^\{"Fn::Join":\["",\["https:\/\/",\{"Ref":"Api\w+"\},"\.execute-api\.us-east-1\.",\{"Ref":"AWS::URLSuffix"\},"\/"\]\]\}$/;

let dist: ReturnType<typeof fakeWebDist>;
let template: Template;
beforeAll(() => {
  dist = fakeWebDist();
  template = buildStack(dist.path).template;
});
afterAll(() => dist.cleanup());

const fns = () => blastGuardFunctions(template);

describe("the four functions (Task 13.1, 13.2)", () => {
  it("are exactly four, on ARM64 and Node.js 24.x, with the design's memory and timeouts", () => {
    const { analyze, history, webhook, worker } = fns();
    const expected = { analyze: [1769, 29], history: [256, 5], webhook: [256, 10], worker: [1769, 120] } as const;
    for (const [name, fn] of Object.entries({ analyze, history, webhook, worker })) {
      expect(fn.properties["Runtime"], name).toBe("nodejs24.x");
      expect(fn.properties["Architectures"], name).toEqual(["arm64"]);
      expect(fn.properties["Handler"], name).toBe("index.handler");
      const [memory, timeout] = expected[name as keyof typeof expected];
      expect([name, fn.properties["MemorySize"], fn.properties["Timeout"]]).toEqual([name, memory, timeout]);
    }
    expect(Object.keys(FUNCTION_DESCRIPTIONS)).toHaveLength(4);
  });

  it("is the only BlastGuard compute: every other function in the template is a CDK-managed helper", () => {
    const all = Object.values(template.findResources("AWS::Lambda::Function") as Resources);
    const blastguard = all.filter((fn) => String(fn.Properties?.["Description"] ?? "").startsWith("BlastGuard:"));
    expect(blastguard).toHaveLength(4);
    expect(all.length - blastguard.length).toBeLessThanOrEqual(2); // the bucket deployment and the bucket's auto-delete
  });

  it("each log to a group that keeps two weeks", () => {
    const groups = Object.values(template.findResources("AWS::Logs::LogGroup") as Resources).filter((g) => g.Properties?.["RetentionInDays"] === 14);
    expect(groups).toHaveLength(4);
    for (const fn of Object.values(fns())) {
      expect(fn.properties["LoggingConfig"]?.["LogGroup"], fn.logicalId).toEqual({ Ref: expect.stringMatching(/Logs/) });
    }
  });

  it("have an explicit role with no AWS managed policy, so nothing is granted by default", () => {
    const roles = template.findResources("AWS::IAM::Role") as Resources;
    for (const fn of Object.values(fns())) {
      const role = roles[fn.roleLogicalId];
      expect(role?.Properties?.["ManagedPolicyArns"], fn.logicalId).toBeUndefined();
      expect(role?.Properties?.["AssumeRolePolicyDocument"]?.["Statement"]?.[0]?.["Principal"]).toEqual({ Service: "lambda.amazonaws.com" });
    }
  });

  it("get the table, the model, and parameter names through the environment, and no secret", () => {
    const { analyze, history, webhook, worker } = fns();
    const env = (fn: { properties: Record<string, any> }) => fn.properties["Environment"]?.["Variables"] as Record<string, unknown>;

    expect(env(analyze)).toEqual({
      TABLE_NAME: { Ref: expect.stringMatching(/^Scans/) },
      BEDROCK_MODEL_ID: DEFAULT_BEDROCK_MODEL_ID,
      GITHUB_TOKEN_PARAM: DEFAULT_GITHUB_TOKEN_PARAM,
      DASHBOARD_URL_PARAM,
      ALLOWED_OWNERS: "",
      SCAN_BUDGET_MS: "25000",
    });
    expect(env(worker)).toEqual({
      TABLE_NAME: { Ref: expect.stringMatching(/^Scans/) },
      BEDROCK_MODEL_ID: DEFAULT_BEDROCK_MODEL_ID,
      GITHUB_TOKEN_PARAM: DEFAULT_GITHUB_TOKEN_PARAM,
      DASHBOARD_URL_PARAM,
      SCAN_BUDGET_MS: "110000",
    });
    expect(env(history)).toEqual({ TABLE_NAME: { Ref: expect.stringMatching(/^Scans/) } });
    expect(env(webhook)).toEqual({ WEBHOOK_SECRET_PARAM: DEFAULT_WEBHOOK_SECRET_PARAM, WORKER_FUNCTION_NAME: { Ref: worker.logicalId }, ALLOWED_OWNERS: "" });

    // Every value is a name, a number, or a reference: never a token.
    for (const fn of [analyze, history, webhook, worker]) {
      for (const [key, value] of Object.entries(env(fn))) {
        if (typeof value !== "string") continue;
        expect(value, key).not.toMatch(/^(ghp_|github_pat_|gho_|ghs_|sk-|AKIA)/);
        expect(value.length, key).toBeLessThan(60);
      }
    }
  });

  it("retries the asynchronous worker once", () => {
    template.hasResourceProperties("AWS::Lambda::EventInvokeConfig", { MaximumRetryAttempts: 1, Qualifier: "$LATEST", FunctionName: { Ref: fns().worker.logicalId } });
  });
});

describe("DynamoDB (Task 13.2)", () => {
  it("is one on-demand table with the documented keys, a TTL on expiresAt, and RETAIN", () => {
    template.resourceCountIs("AWS::DynamoDB::Table", 1);
    const [table] = Object.values(template.findResources("AWS::DynamoDB::Table") as Resources);
    expect(table?.DeletionPolicy).toBe("Retain");
    expect(table?.UpdateReplacePolicy).toBe("Retain");
    expect(table?.Properties).toMatchObject({
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }],
      TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
    });
    expect(table?.Properties?.["ProvisionedThroughput"]).toBeUndefined();
  });

  it("has gsi1 with ProjectionType ALL, so history reads `result` straight from the index", () => {
    const [table] = Object.values(template.findResources("AWS::DynamoDB::Table") as Resources);
    const indexes = table?.Properties?.["GlobalSecondaryIndexes"] as Array<Record<string, any>>;
    expect(indexes).toHaveLength(1);
    expect(indexes[0]).toEqual({
      IndexName: "gsi1",
      KeySchema: [{ AttributeName: "gsi1pk", KeyType: "HASH" }, { AttributeName: "gsi1sk", KeyType: "RANGE" }],
      Projection: { ProjectionType: "ALL" },
    });
    expect(indexes[0]?.["ProvisionedThroughput"]).toBeUndefined();
    expect(GSI_NAME).toBe("gsi1");
  });

  it("declares exactly the four key attributes", () => {
    const [table] = Object.values(template.findResources("AWS::DynamoDB::Table") as Resources);
    const attributes = (table?.Properties?.["AttributeDefinitions"] as Array<{ AttributeName: string; AttributeType: string }>).map((a) => `${a.AttributeName}:${a.AttributeType}`).sort();
    expect(attributes).toEqual(["gsi1pk:S", "gsi1sk:S", "pk:S", "sk:S"]);
  });
});

describe("least-privilege IAM (Task 13.2)", () => {
  it("analyze-pr: its parameter, the model, and two table actions", () => {
    const permissions = permissionsOf(template, fns().analyze);
    expect(Object.keys(permissions).sort()).toEqual(["bedrock:InvokeModel", "dynamodb:GetItem", "dynamodb:PutItem", "ssm:GetParameter"]);
    expect(permissions["ssm:GetParameter"]).toEqual([JSON.stringify(`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${DEFAULT_GITHUB_TOKEN_PARAM}`)]);
  });

  it("history: Query on the one index, and nothing else", () => {
    const permissions = permissionsOf(template, fns().history);
    expect(Object.keys(permissions)).toEqual(["dynamodb:Query"]);
    expect(permissions["dynamodb:Query"]).toHaveLength(1);
    // The index ARN, not the table's: the table's ARN joined with "/index/gsi1".
    expect(JSON.parse(permissions["dynamodb:Query"]?.[0] ?? "null")).toEqual({ "Fn::Join": ["", [{ "Fn::GetAtt": [expect.stringMatching(/^Scans/), "Arn"] }, "/index/gsi1"]] });
  });

  it("webhook: its secret and invoking the worker, and nothing else", () => {
    const { webhook, worker } = fns();
    const permissions = permissionsOf(template, webhook);
    expect(Object.keys(permissions).sort()).toEqual(["lambda:InvokeFunction", "ssm:GetParameter"]);
    expect(permissions["ssm:GetParameter"]).toEqual([JSON.stringify(`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${DEFAULT_WEBHOOK_SECRET_PARAM}`)]);
    expect(permissions["lambda:InvokeFunction"]?.every((resource) => resource.includes(worker.logicalId))).toBe(true);
  });

  it("comment-worker: both its parameters, the model, and three table actions", () => {
    const permissions = permissionsOf(template, fns().worker);
    expect(Object.keys(permissions).sort()).toEqual(["bedrock:InvokeModel", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "ssm:GetParameter"]);
    expect(permissions["ssm:GetParameter"]).toEqual([
      JSON.stringify(`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${DEFAULT_GITHUB_TOKEN_PARAM}`),
      JSON.stringify(`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${DASHBOARD_URL_PARAM}`),
    ]);
  });

  it("grants Bedrock on the inference profile and on its foundation model in any region, and no bare wildcard", () => {
    const [analyze, worker] = [fns().analyze, fns().worker].map((fn) => permissionsOf(template, fn)["bedrock:InvokeModel"]);
    const arns = [`"arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/us.amazon.nova-2-lite-v1:0"`, `"arn:aws:bedrock:*::foundation-model/amazon.nova-2-lite-v1:0"`];
    expect(analyze).toEqual(arns);
    expect(worker).toEqual(arns);
  });

  it("never grants an action or a resource of '*', a table Scan, a Delete, or a managed policy, on any BlastGuard function", () => {
    for (const [name, fn] of Object.entries(fns())) {
      for (const statement of statementsFor(template, fn.roleLogicalId)) {
        expect(statement.Effect).toBe("Allow");
        for (const action of actionsOf(statement)) {
          expect(action, name).not.toBe("*");
          expect(action, name).not.toMatch(/^[a-z0-9]+:\*$/);
          expect(action, name).not.toMatch(/Scan|Delete|BatchWrite|CreateTable|PassRole|AssumeRole|kms:/);
        }
        for (const resource of resourcesOf(statement)) expect(resource, name).not.toBe("*");
        expect(statement.Condition).toBeUndefined();
      }
    }
  });

  it("lets only the webhook invoke a function, and only the worker", () => {
    for (const [name, fn] of Object.entries(fns())) {
      const invokes = Object.keys(permissionsOf(template, fn)).filter((action) => action.startsWith("lambda:"));
      expect(invokes, name).toEqual(name === "webhook" ? ["lambda:InvokeFunction"] : []);
    }
  });

  it("lets the secrets be read only by the function that needs each", () => {
    const holders = (arn: string) =>
      Object.entries(fns()).filter(([, fn]) => (permissionsOf(template, fn)["ssm:GetParameter"] ?? []).some((resource) => resource.includes(arn))).map(([name]) => name).sort();
    expect(holders(DEFAULT_GITHUB_TOKEN_PARAM)).toEqual(["analyze", "worker"]);
    expect(holders(DEFAULT_WEBHOOK_SECRET_PARAM)).toEqual(["webhook"]);
    expect(holders(DASHBOARD_URL_PARAM)).toEqual(["worker"]);
  });
});

describe("the HTTP API (Task 13.3)", () => {
  it("has exactly the three routes, each integrated with its own function", () => {
    template.resourceCountIs("AWS::ApiGatewayV2::Api", 1);
    const routes = Object.values(template.findResources("AWS::ApiGatewayV2::Route") as Resources).map((r) => r.Properties?.["RouteKey"] as string).sort();
    expect(routes).toEqual(["GET /api/history", "POST /api/analyze-pr", "POST /api/webhook"]);
    expect(template.findResources("AWS::ApiGatewayV2::Route")).not.toHaveProperty("$default");

    const integrations = Object.values(template.findResources("AWS::ApiGatewayV2::Integration") as Resources);
    expect(integrations).toHaveLength(3);
    for (const integration of integrations) {
      expect(integration.Properties).toMatchObject({ IntegrationType: "AWS_PROXY", PayloadFormatVersion: "2.0" });
    }
    const targets = integrations.map((i) => JSON.stringify(i.Properties?.["IntegrationUri"])).sort();
    expect(targets.every((target, i) => Object.values(fns()).some((fn) => target.includes(fn.logicalId)) && targets.indexOf(target) === i)).toBe(true);
  });

  it("has no authorizer and no CORS configuration: the dashboard and the API share one origin", () => {
    template.resourceCountIs("AWS::ApiGatewayV2::Authorizer", 0);
    const [api] = Object.values(template.findResources("AWS::ApiGatewayV2::Api") as Resources);
    expect(api?.Properties?.["CorsConfiguration"]).toBeUndefined();
    expect(api?.Properties?.["ProtocolType"]).toBe("HTTP");
  });

  it("throttles the stage to 5 requests a second with a burst of 10, and deploys automatically", () => {
    template.resourceCountIs("AWS::ApiGatewayV2::Stage", 1);
    template.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      StageName: "$default",
      AutoDeploy: true,
      DefaultRouteSettings: { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 },
    });
    expect(API_THROTTLE).toEqual({ rateLimit: 5, burstLimit: 10 });
  });

  it("lets API Gateway invoke only the function behind each route", () => {
    const permissions = Object.values(template.findResources("AWS::Lambda::Permission") as Resources).filter((p) => p.Properties?.["Principal"] === "apigateway.amazonaws.com");
    expect(permissions).toHaveLength(3);
    for (const permission of permissions) expect(permission.Properties?.["Action"]).toBe("lambda:InvokeFunction");
  });
});

describe("web hosting (Task 13.4)", () => {
  it("is a private bucket: every public-access block on, TLS enforced, encrypted", () => {
    const buckets = Object.values(template.findResources("AWS::S3::Bucket") as Resources);
    expect(buckets).toHaveLength(1);
    expect(buckets[0]?.Properties).toMatchObject({
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] },
    });
    expect(buckets[0]?.Properties?.["WebsiteConfiguration"]).toBeUndefined();
    expect(buckets[0]?.Properties?.["AccessControl"]).toBeUndefined();
  });

  it("reads the bucket only through CloudFront Origin Access Control, never a public policy", () => {
    template.hasResourceProperties("AWS::CloudFront::OriginAccessControl", {
      OriginAccessControlConfig: { OriginAccessControlOriginType: "s3", SigningBehavior: "always", SigningProtocol: "sigv4" },
    });
    const policies = Object.values(template.findResources("AWS::S3::BucketPolicy") as Resources);
    const statements = policies.flatMap((p) => p.Properties?.["PolicyDocument"]?.["Statement"] as Array<Record<string, any>>);
    expect(statements.some((s) => s["Effect"] === "Deny" && s["Condition"]?.["Bool"]?.["aws:SecureTransport"] === "false")).toBe(true);
    const reads = statements.filter((s) => s["Effect"] === "Allow" && s["Principal"]?.["Service"] === "cloudfront.amazonaws.com");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.["Action"]).toBe("s3:GetObject");
    expect(reads[0]?.["Condition"]?.["StringEquals"]?.["AWS:SourceArn"]).toBeDefined(); // only this distribution
    for (const s of statements) expect(s["Principal"]).not.toBe("*");
    for (const s of statements.filter((x) => x["Effect"] === "Allow")) expect(JSON.stringify(s["Principal"])).not.toMatch(/"AWS":"\*"|"\*"/);
  });

  it("serves the dashboard with CACHING_OPTIMIZED and the security headers, and redirects http to https", () => {
    const [distribution] = Object.values(template.findResources("AWS::CloudFront::Distribution") as Resources);
    const config = distribution?.Properties?.["DistributionConfig"];
    expect(config.DefaultRootObject).toBe("index.html");
    expect(config.DefaultCacheBehavior).toMatchObject({
      CachePolicyId: CACHING_OPTIMIZED,
      ResponseHeadersPolicyId: SECURITY_HEADERS,
      ViewerProtocolPolicy: "redirect-to-https",
      Compress: true,
      AllowedMethods: ["GET", "HEAD"],
    });
  });

  it("forwards /api/* to the HTTP API with caching off, every method, no Host header, and https only", () => {
    const [distribution] = Object.values(template.findResources("AWS::CloudFront::Distribution") as Resources);
    const config = distribution?.Properties?.["DistributionConfig"];
    expect(config.CacheBehaviors).toHaveLength(1);
    expect(config.CacheBehaviors[0]).toMatchObject({
      PathPattern: "/api/*",
      CachePolicyId: CACHING_DISABLED,
      OriginRequestPolicyId: ALL_VIEWER_EXCEPT_HOST_HEADER,
      ViewerProtocolPolicy: "https-only",
      AllowedMethods: ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"],
    });
    const origins = config.Origins as Array<Record<string, any>>;
    expect(origins).toHaveLength(2);
    const apiOrigin = origins.find((o) => o["CustomOriginConfig"] !== undefined);
    expect(apiOrigin?.["CustomOriginConfig"]).toMatchObject({ OriginProtocolPolicy: "https-only" });
    expect(JSON.stringify(apiOrigin?.["DomainName"])).toContain(".execute-api.");
    const bucketOrigin = origins.find((o) => o["S3OriginConfig"] !== undefined);
    expect(bucketOrigin?.["OriginAccessControlId"]).toBeDefined();
    expect(bucketOrigin?.["S3OriginConfig"]?.["OriginAccessIdentity"]).toBe(""); // OAC, not the legacy identity
  });

  it("has no custom error responses, which would rewrite the API's own error codes", () => {
    const [distribution] = Object.values(template.findResources("AWS::CloudFront::Distribution") as Resources);
    expect(distribution?.Properties?.["DistributionConfig"]?.["CustomErrorResponses"]).toBeUndefined();
  });

  it("deploys web/dist to the bucket and invalidates /*", () => {
    template.hasResourceProperties("Custom::CDKBucketDeployment", { DistributionPaths: ["/*"], Prune: true, DestinationBucketName: { Ref: Match.stringLikeRegexp("^Dashboard") } });
  });

  it("writes the dashboard URL to a plain SSM parameter the worker reads, which breaks the dependency cycle", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", { Name: DASHBOARD_URL_PARAM, Type: "String", Value: Match.anyValue() });
    const parameters = Object.values(template.findResources("AWS::SSM::Parameter") as Resources);
    expect(parameters).toHaveLength(1); // the secrets are not created here: CloudFormation cannot create a SecureString
    const [distributionId] = Object.keys(template.findResources("AWS::CloudFront::Distribution"));
    for (const fn of Object.values(fns())) {
      expect(JSON.stringify(fn.properties["Environment"]), fn.logicalId).not.toContain(distributionId ?? "unreachable");
    }
  });

  it("outputs the dashboard URL, the API URL, the webhook URL, and the table name", () => {
    const outputs = template.toJSON()["Outputs"] as Record<string, { Value: unknown }>;
    expect(Object.keys(outputs).sort()).toEqual(["ApiUrl", "DashboardUrl", "TableName", "WebhookUrl"]);
    expect(JSON.stringify(outputs["ApiUrl"]?.Value)).toMatch(API_URL);
    expect(JSON.stringify(outputs["DashboardUrl"]?.Value)).toMatch(/^\{"Fn::Join":\["",\["https:\/\/",\{"Fn::GetAtt":\["Distribution\w+","DomainName"\]\}\]\]\}$/);
    expect(JSON.stringify(outputs["WebhookUrl"]?.Value)).toMatch(/\/api\/webhook"\]\]\}$/);
    expect(outputs["TableName"]?.Value).toEqual({ Ref: expect.stringMatching(/^Scans/) });
  });
});

describe("without CloudFront (-c skipCloudFront=true)", () => {
  // CDK passes `-c key=value` as a string, so the flag is the string "true".
  let bare: Template;
  beforeAll(() => {
    bare = buildStack(dist.path, {}, { skipCloudFront: "true" }).template;
  });

  it("creates no CloudFront resource, bucket deployment, or dashboard URL parameter", () => {
    const types = Object.values(bare.toJSON()["Resources"] as Resources).map((r) => r.Type);
    expect(types.filter((type) => type.startsWith("AWS::CloudFront::"))).toEqual([]);
    bare.resourceCountIs("Custom::CDKBucketDeployment", 0);
    bare.resourceCountIs("AWS::SSM::Parameter", 0);
  });

  it("keeps the API, its three routes and throttling, the four functions, and the table", () => {
    bare.resourceCountIs("AWS::ApiGatewayV2::Api", 1);
    bare.resourceCountIs("AWS::ApiGatewayV2::Route", 3);
    bare.hasResourceProperties("AWS::ApiGatewayV2::Stage", { StageName: "$default", DefaultRouteSettings: { ThrottlingRateLimit: API_THROTTLE.rateLimit, ThrottlingBurstLimit: API_THROTTLE.burstLimit } });
    expect(Object.keys(blastGuardFunctions(bare))).toHaveLength(4);
    bare.resourceCountIs("AWS::DynamoDB::Table", 1);
  });

  it("grants the same permissions as the full stack", () => {
    const full = fns();
    const without = blastGuardFunctions(bare);
    for (const name of Object.keys(FUNCTION_DESCRIPTIONS) as Array<keyof typeof FUNCTION_DESCRIPTIONS>) {
      expect(permissionsOf(bare, without[name]), name).toEqual(permissionsOf(template, full[name]));
    }
  });

  it("outputs the API URL and points the webhook URL straight at the API", () => {
    const outputs = bare.toJSON()["Outputs"] as Record<string, { Value: unknown }>;
    expect(Object.keys(outputs).sort()).toEqual(["ApiUrl", "TableName", "WebhookUrl"]);
    expect(JSON.stringify(outputs["ApiUrl"]?.Value)).toMatch(API_URL);
    expect(JSON.stringify(outputs["WebhookUrl"]?.Value)).toMatch(/^\{"Fn::Join":\["",\["https:\/\/",\{"Ref":"Api\w+"\},"\.execute-api\.us-east-1\.",\{"Ref":"AWS::URLSuffix"\},"\/api\/webhook"\]\]\}$/);
  });

  it("synthesizes without a built dashboard, which only the bucket deployment reads", () => {
    expect(() => buildStack(`${dist.path}-not-built`, {}, { skipCloudFront: "true" })).not.toThrow();
  });

  it("treats any value but the string \"true\" as false", () => {
    for (const value of ["false", "1", ""]) {
      buildStack(dist.path, {}, { skipCloudFront: value }).template.resourceCountIs("AWS::CloudFront::Distribution", 1);
    }
  });
});

describe("memory cap (-c maxMemoryMb=512, for a new account's Lambda limit)", () => {
  const memories = (t: Template) => Object.fromEntries(Object.entries(blastGuardFunctions(t)).map(([name, fn]) => [name, fn.properties["MemorySize"]]));

  it("caps the two scanning functions and leaves the smaller ones at their size", () => {
    expect(memories(buildStack(dist.path, {}, { maxMemoryMb: "512" }).template)).toEqual({ analyze: 512, history: 256, webhook: 256, worker: 512 });
  });

  it("changes nothing when unset", () => {
    expect(memories(template)).toEqual({ analyze: 1769, history: 256, webhook: 256, worker: 1769 });
  });

  it.each(["abc", "64", "512.5", "20000"])("refuses %s", (value) => {
    expect(() => buildStack(dist.path, {}, { maxMemoryMb: value })).toThrowError(/maxMemoryMb must be a whole number of MB from 128 to 10240/);
  });
});

describe("Free Tier guard (Constraint C5)", () => {
  const FORBIDDEN = [
    "AWS::EC2::VPC",
    "AWS::EC2::Subnet",
    "AWS::EC2::NatGateway",
    "AWS::EC2::EIP",
    "AWS::EC2::Instance",
    "AWS::EC2::SecurityGroup",
    "AWS::EC2::VPCEndpoint",
    "AWS::RDS::DBInstance",
    "AWS::RDS::DBCluster",
    "AWS::ElasticLoadBalancingV2::LoadBalancer",
    "AWS::ECS::Cluster",
    "AWS::EKS::Cluster",
    "AWS::ElastiCache::CacheCluster",
    "AWS::OpenSearchService::Domain",
    "AWS::Kinesis::Stream",
    "AWS::SecretsManager::Secret",
    "AWS::KMS::Key",
    "AWS::WAFv2::WebACL",
    "AWS::Route53::HostedZone",
    "AWS::Lambda::Version",
  ] as const;

  it.each(FORBIDDEN)("has no %s", (type) => {
    template.resourceCountIs(type, 0);
  });

  it("uses only the services the design names", () => {
    const types = new Set(Object.values(template.toJSON()["Resources"] as Resources).map((r) => r.Type.split("::").slice(0, 2).join("::")));
    const allowed = new Set(["AWS::ApiGatewayV2", "AWS::CloudFront", "AWS::DynamoDB", "AWS::IAM", "AWS::Lambda", "AWS::Logs", "AWS::S3", "AWS::SSM", "Custom::CDKBucketDeployment", "Custom::S3AutoDeleteObjects"]);
    expect([...types].filter((type) => !allowed.has(type))).toEqual([]);
  });

  it("puts no function in a VPC, reserves no concurrency, and provisions no capacity", () => {
    for (const [name, fn] of Object.entries(fns())) {
      expect(fn.properties["VpcConfig"], name).toBeUndefined();
      expect(fn.properties["ReservedConcurrentExecutions"], name).toBeUndefined();
    }
    template.resourceCountIs("AWS::Lambda::EventSourceMapping", 0);
    for (const table of Object.values(template.findResources("AWS::DynamoDB::Table") as Resources)) {
      expect(table.Properties?.["BillingMode"]).toBe("PAY_PER_REQUEST");
    }
  });

  it("uses the cheapest CloudFront price class", () => {
    template.hasResourceProperties("AWS::CloudFront::Distribution", { DistributionConfig: { PriceClass: "PriceClass_100" } });
  });
});

describe("settings (Task 13.2)", () => {
  const withProps = (props: Parameters<typeof buildStack>[1]) => buildStack(dist.path, props).template;

  it("reads the four context parameters, with the documented defaults", () => {
    expect(readContext(() => undefined)).toEqual({
      bedrockModelId: "us.amazon.nova-2-lite-v1:0",
      githubTokenParam: "/blastguard/github-token",
      webhookSecretParam: "/blastguard/webhook-secret",
      allowedOwners: [],
    });
    const given: Record<string, unknown> = { bedrockModelId: "amazon.nova-pro-v1:0", githubTokenParam: "/prod/gh", webhookSecretParam: "/prod/hook", allowedOwners: " Acme, Octo-Org ,," };
    expect(readContext((key) => given[key])).toEqual({ bedrockModelId: "amazon.nova-pro-v1:0", githubTokenParam: "/prod/gh", webhookSecretParam: "/prod/hook", allowedOwners: ["Acme", "Octo-Org"] });
    expect(readContext((key) => (key === "allowedOwners" ? ["a", "b"] : ""))).toMatchObject({ allowedOwners: ["a", "b"], bedrockModelId: "us.amazon.nova-2-lite-v1:0" });
  });

  it("passes custom parameter names to the functions and to the IAM resources", () => {
    const custom = withProps({ githubTokenParam: "/acme/gh-token", webhookSecretParam: "/acme/hook", allowedOwners: ["Acme", "Octo-Org"] });
    const { analyze, webhook, worker } = blastGuardFunctions(custom);
    expect(analyze.properties["Environment"]["Variables"]).toMatchObject({ GITHUB_TOKEN_PARAM: "/acme/gh-token", ALLOWED_OWNERS: "acme,octo-org" });
    expect(webhook.properties["Environment"]["Variables"]).toMatchObject({ WEBHOOK_SECRET_PARAM: "/acme/hook", ALLOWED_OWNERS: "acme,octo-org" });
    expect(permissionsOf(custom, analyze)["ssm:GetParameter"]).toEqual([JSON.stringify(`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/acme/gh-token`)]);
    expect(permissionsOf(custom, webhook)["ssm:GetParameter"]).toEqual([JSON.stringify(`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/acme/hook`)]);
    expect(permissionsOf(custom, worker)["ssm:GetParameter"]).toContain(JSON.stringify(`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/acme/gh-token`));
  });

  it("derives Bedrock permissions from the model ID: a profile gets two ARNs, a plain model one", () => {
    const profile = permissionsOf(withProps({ bedrockModelId: "eu.anthropic.claude-sonnet-4-5-20250929-v1:0" }), fns().analyze)["bedrock:InvokeModel"];
    expect(profile).toEqual([`"arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/eu.anthropic.claude-sonnet-4-5-20250929-v1:0"`, `"arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-4-5-20250929-v1:0"`]);
    const plain = withProps({ bedrockModelId: "amazon.nova-pro-v1:0" });
    expect(permissionsOf(plain, blastGuardFunctions(plain).analyze)["bedrock:InvokeModel"]).toEqual([`"arn:aws:bedrock:${REGION}::foundation-model/amazon.nova-pro-v1:0"`]);
    expect(blastGuardFunctions(plain).worker.properties["Environment"]["Variables"]["BEDROCK_MODEL_ID"]).toBe("amazon.nova-pro-v1:0");
  });

  it.each([
    ["a token parameter that is not a path", { githubTokenParam: "github-token" }, /githubTokenParam must be an SSM parameter path that starts with "\/"/],
    ["a secret parameter with a space", { webhookSecretParam: "/a b" }, /webhookSecretParam must be an SSM parameter path/],
    ["a secret parameter with a wildcard", { webhookSecretParam: "/blastguard/*" }, /webhookSecretParam must be an SSM parameter path/],
    ["a model ID with a wildcard, which would widen the IAM policy", { bedrockModelId: "*" }, /bedrockModelId must be a Bedrock model ID/],
    ["a model ID with a slash", { bedrockModelId: "a/b" }, /bedrockModelId must be a Bedrock model ID/],
    ["an owner with a slash", { allowedOwners: ["acme/evil"] }, /allowedOwners must be GitHub user or organization names/],
    ["an owner of 40 characters", { allowedOwners: ["a".repeat(40)] }, /allowedOwners must be GitHub user or organization names/],
  ] as const)("refuses %s before creating anything", (_name, props, message) => {
    expect(() => buildStack(dist.path, props)).toThrowError(message);
  });

  it("refuses to synth when the dashboard has not been built, and says how to build it", () => {
    const missing = `${dist.path}-not-built`;
    expect(() => buildStack(missing)).toThrowError(/The dashboard has not been built/);
    expect(() => buildStack(missing)).toThrowError(/Run "npm run build -w web" and synth again/);
  });
});
