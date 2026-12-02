/**
 * Dependencies shared by the handlers that scan a pull request (analyze-pr and the comment worker), built on
 * first use and kept for the life of the container.
 *
 * Nothing here calls AWS or GitHub when it is built: SDK clients connect only when a command is sent, and the
 * SSM secrets are read lazily by the loader. A request that fails validation therefore never touches either.
 *
 * The functions that do not scan have their own modules (history-runtime.ts, webhook-runtime.ts). Node loads a
 * static import whether or not the code uses it, so keeping the SDK clients apart is what stops `history` from
 * loading the Bedrock client and `webhook` from loading the DynamoDB one.
 */
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SSMClient } from "@aws-sdk/client-ssm";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createBedrockSummarizer, type Summarizer } from "../bedrock/summarize.js";
import { loadConfig, type Config, type SecretLoader } from "../config.js";
import { createGithubClient, type GithubClient, type GithubPort } from "../github/client.js";
import { createSecretLoader } from "../secrets.js";
import { createDynamoScanStore, type ScanStore } from "../store/scans.js";

export type Env = Readonly<Record<string, string | undefined>>;

export interface Runtime {
  readonly config: Config;
  readonly github: GithubPort;
  readonly store: ScanStore;
  readonly summarizer: Summarizer;
  readonly secrets: SecretLoader;
}

/** The comment worker also writes to GitHub, and links to the dashboard. */
export interface WorkerRuntime extends Runtime {
  readonly github: GithubClient;
}

export function createRuntime(env: Env = process.env): WorkerRuntime {
  const config = loadConfig(env);
  const secrets = createSecretLoader(new SSMClient({}));
  return {
    config,
    secrets,
    github: createGithubClient({ getToken: async () => (await secrets.get(config.githubTokenParam))?.reveal() }),
    store: createDynamoScanStore({ client: DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }), tableName: config.tableName }),
    summarizer: createBedrockSummarizer({ client: new BedrockRuntimeClient({}), modelId: config.bedrockModelId }),
  };
}

let cached: WorkerRuntime | undefined;

/** The runtime for this container. A configuration error is not cached, so a fixed deployment recovers. */
export function getRuntime(): WorkerRuntime {
  cached ??= createRuntime();
  return cached;
}