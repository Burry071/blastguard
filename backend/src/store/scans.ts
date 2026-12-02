/**
 * Scan persistence (design.md, "Persistence"): one DynamoDB table, `PAY_PER_REQUEST`, behind a small
 * interface so tests use an in-memory fake instead of AWS.
 *
 * | attribute      | value                                                                       |
 * | pk             | `PR#{owner}/{repo}#{number}` (owner and repo lowercased)                     |
 * | sk             | `SHA#{headSha}#R{RULESET_VERSION}`                                           |
 * | gsi1pk         | `PUBLIC`, written only for public repositories (a sparse index)              |
 * | gsi1sk         | `{createdAt}#{scanId}`                                                      |
 * | result         | the `ScanResult` as a JSON string, parsed with `ScanResultSchema` on read     |
 * | reviewHeadSha  | the head SHA whose suggestion review was posted (webhook only)               |
 * | expiresAt      | TTL: `createdAt` plus 90 days, in epoch seconds                             |
 *
 * Private-repository scans never get `gsi1pk`, so they cannot appear in `recentPublic` (Requirement 2.9).
 * Every result is passed through `fitForStorage` before it is written, so an item is always far under 400 KB.
 *
 * The `gsi1` index must project `result` (`ProjectionType: ALL`), because history reads it from the index.
 */
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { RULESET_VERSION, ScanResultSchema, type ScanResult } from "../contracts.js";
import { LIMITS } from "../limits.js";
import type { PrCoordinates } from "../pr-url.js";
import { fitForStorage } from "./fit.js";

export type Visibility = "public" | "private";

export interface ScanStore {
  /** The stored scan for this PR at this head commit and the current ruleset, or `undefined`. */
  get(ref: PrCoordinates, headSha: string): Promise<ScanResult | undefined>;
  /**
   * Stores the scan, fitted to the size budget, and returns what is stored. If a scan already exists for the
   * same PR, head commit, and ruleset, nothing is written and that existing scan is returned, so concurrent
   * scans of one commit converge on one result.
   */
  put(scan: ScanResult, visibility: Visibility): Promise<ScanResult>;
  /** The newest public scans, newest first. Never includes a private scan. */
  recentPublic(limit?: number): Promise<ScanResult[]>;
  /**
   * Records that the suggestion review for this head commit was posted. True only for the call that set it,
   * so two concurrent workers cannot both post. False when it was already set, or when no scan is stored.
   */
  markReviewPosted(ref: PrCoordinates, headSha: string): Promise<boolean>;
  /**
   * Undoes `markReviewPosted` for a review that could not be posted, so a retry can post it. It only clears a
   * mark made for this same head commit, and does nothing when there is none.
   */
  releaseReview(ref: PrCoordinates, headSha: string): Promise<void>;
}

export const PUBLIC_PARTITION = "PUBLIC";
export const GSI_NAME = "gsi1";
export const TTL_DAYS = 90;
export const MAX_HISTORY_PAGES = 10;

export const CONDITIONS = {
  absent: "attribute_not_exists(pk)",
  reviewable: "attribute_exists(pk) AND attribute_not_exists(reviewHeadSha)",
  reviewMarkedFor: "reviewHeadSha = :sha",
} as const;

export function partitionKey(ref: PrCoordinates): string {
  return `PR#${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`;
}

export function sortKey(headSha: string, rulesetVersion: number = RULESET_VERSION): string {
  return `SHA#${headSha}#R${rulesetVersion}`;
}

/** Epoch seconds at which DynamoDB may delete the item. */
export function expiresAtFor(createdAt: string): number {
  return Math.floor(Date.parse(createdAt) / 1000) + TTL_DAYS * 24 * 60 * 60;
}

export interface ScanItem {
  readonly pk: string;
  readonly sk: string;
  readonly gsi1pk?: string;
  readonly gsi1sk: string;
  readonly scanId: string;
  readonly createdAt: string;
  readonly source: string;
  readonly visibility: Visibility;
  readonly result: string;
  readonly reviewHeadSha?: string;
  readonly expiresAt: number;
}

/** Fits the scan to the size budget and builds the item for it. */
export function toItem(scan: ScanResult, visibility: Visibility): { item: ScanItem; stored: ScanResult } {
  const stored = fitForStorage(scan);
  const item: ScanItem = {
    pk: partitionKey(stored.pr),
    sk: sortKey(stored.pr.headSha, stored.rulesetVersion),
    ...(visibility === "public" ? { gsi1pk: PUBLIC_PARTITION } : {}),
    gsi1sk: `${stored.createdAt}#${stored.scanId}`,
    scanId: stored.scanId,
    createdAt: stored.createdAt,
    source: stored.source,
    visibility,
    result: JSON.stringify(stored),
    expiresAt: expiresAtFor(stored.createdAt),
  };
  return { item, stored };
}

/** The result in a stored item, or `undefined` when it is missing or no longer matches the contract. */
export function parseStoredResult(raw: unknown): ScanResult | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = ScanResultSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function isConditionalFailure(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "ConditionalCheckFailedException";
}

export interface DynamoScanStoreOptions {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
}

export function createDynamoScanStore({ client, tableName }: DynamoScanStoreOptions): ScanStore {
  async function read(ref: PrCoordinates, headSha: string): Promise<ScanResult | undefined> {
    // Consistent: after a lost write race the winner's item must be visible to the reader.
    const output = await client.send(new GetCommand({ TableName: tableName, Key: { pk: partitionKey(ref), sk: sortKey(headSha) }, ConsistentRead: true }));
    return parseStoredResult(output.Item?.["result"]);
  }

  return {
    get: read,

    async put(scan, visibility) {
      const { item, stored } = toItem(scan, visibility);
      try {
        await client.send(new PutCommand({ TableName: tableName, Item: item, ConditionExpression: CONDITIONS.absent }));
        return stored;
      } catch (cause) {
        if (!isConditionalFailure(cause)) throw cause;
      }

      const existing = await read(stored.pr, stored.pr.headSha);
      if (existing !== undefined) return existing;
      // The item that blocked the write cannot be read back (an older contract or a damaged value): replace it.
      await client.send(new PutCommand({ TableName: tableName, Item: item }));
      return stored;
    },

    async recentPublic(limit = LIMITS.maxHistoryScans) {
      const wanted = Math.max(0, Math.min(limit, LIMITS.maxHistoryScans));
      const scans: ScanResult[] = [];
      let startKey: Record<string, unknown> | undefined;

      // One Query on the sparse index, newest first. A page ends at 1 MB, so keep reading until `wanted`
      // results are in hand. Items that no longer parse are skipped, not fatal.
      for (let page = 0; page < MAX_HISTORY_PAGES && scans.length < wanted; page++) {
        const output = await client.send(
          new QueryCommand({
            TableName: tableName,
            IndexName: GSI_NAME,
            KeyConditionExpression: "gsi1pk = :p",
            ExpressionAttributeValues: { ":p": PUBLIC_PARTITION },
            ProjectionExpression: "#result",
            ExpressionAttributeNames: { "#result": "result" },
            ScanIndexForward: false,
            Limit: wanted - scans.length,
            ...(startKey === undefined ? {} : { ExclusiveStartKey: startKey }),
          }),
        );
        for (const item of output.Items ?? []) {
          const scan = parseStoredResult(item["result"]);
          if (scan !== undefined && scans.length < wanted) scans.push(scan);
        }
        startKey = output.LastEvaluatedKey;
        if (startKey === undefined) break;
      }
      return scans;
    },

    async markReviewPosted(ref, headSha) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { pk: partitionKey(ref), sk: sortKey(headSha) },
            UpdateExpression: "SET reviewHeadSha = :sha",
            ConditionExpression: CONDITIONS.reviewable,
            ExpressionAttributeValues: { ":sha": headSha },
          }),
        );
        return true;
      } catch (cause) {
        if (isConditionalFailure(cause)) return false;
        throw cause;
      }
    },

    async releaseReview(ref, headSha) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { pk: partitionKey(ref), sk: sortKey(headSha) },
            UpdateExpression: "REMOVE reviewHeadSha",
            ConditionExpression: CONDITIONS.reviewMarkedFor,
            ExpressionAttributeValues: { ":sha": headSha },
          }),
        );
      } catch (cause) {
        if (!isConditionalFailure(cause)) throw cause;
      }
    },
  };
}
