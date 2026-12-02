/**
 * What the webhook function needs: its secret, and a way to start the comment worker. It imports the SSM and
 * Lambda clients and no others.
 */
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { SSMClient } from "@aws-sdk/client-ssm";
import { loadWebhookConfig, type SecretLoader, type WebhookConfig } from "../config.js";
import { createSecretLoader } from "../secrets.js";

export interface WebhookRuntime {
  readonly config: WebhookConfig;
  readonly secrets: SecretLoader;
  /** Starts the comment worker without waiting for it (an asynchronous invoke). */
  invokeWorker(payload: unknown): Promise<void>;
}

export function createWebhookRuntime(env: Readonly<Record<string, string | undefined>> = process.env): WebhookRuntime {
  const config = loadWebhookConfig(env);
  const lambda = new LambdaClient({});
  return {
    config,
    secrets: createSecretLoader(new SSMClient({})),
    async invokeWorker(payload) {
      await lambda.send(new InvokeCommand({ FunctionName: config.workerFunctionName, InvocationType: "Event", Payload: Buffer.from(JSON.stringify(payload), "utf8") }));
    },
  };
}

let cached: WebhookRuntime | undefined;

export function getWebhookRuntime(): WebhookRuntime {
  cached ??= createWebhookRuntime();
  return cached;
}