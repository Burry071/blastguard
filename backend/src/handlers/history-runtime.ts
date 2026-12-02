/**
 * What the history function needs: one table, read through one index. It imports no other AWS client.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { loadHistoryConfig, type HistoryConfig } from "../config.js";
import { createDynamoScanStore, type ScanStore } from "../store/scans.js";

export interface HistoryRuntime {
  readonly config: HistoryConfig;
  readonly store: ScanStore;
}

export function createHistoryRuntime(env: Readonly<Record<string, string | undefined>> = process.env): HistoryRuntime {
  const config = loadHistoryConfig(env);
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  return { config, store: createDynamoScanStore({ client, tableName: config.tableName }) };
}

let cached: HistoryRuntime | undefined;

export function getHistoryRuntime(): HistoryRuntime {
  cached ??= createHistoryRuntime();
  return cached;
}