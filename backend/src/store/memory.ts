/**
 * In-memory `ScanStore` for tests. It builds the same items as the DynamoDB store (`toItem`), keeps them as
 * JSON strings, and parses them on read, so a result that would not survive storage fails here too.
 */
import { LIMITS } from "../limits.js";
import { RULESET_VERSION } from "../contracts.js";
import { compareStrings } from "../compare.js";
import { PUBLIC_PARTITION, parseStoredResult, partitionKey, sortKey, toItem, type ScanItem, type ScanStore } from "./scans.js";

export interface MemoryScanStore extends ScanStore {
  /** Every stored item, for assertions. */
  items(): readonly ScanItem[];
  /** The `reviewHeadSha` of a stored scan. */
  reviewHeadSha(ref: { owner: string; repo: string; number: number }, headSha: string): string | undefined;
}

export function createMemoryScanStore(): MemoryScanStore {
  const table = new Map<string, ScanItem>();
  const keyOf = (pk: string, sk: string): string => `${pk}\u0000${sk}`;

  return {
    async get(ref, headSha) {
      return parseStoredResult(table.get(keyOf(partitionKey(ref), sortKey(headSha, RULESET_VERSION)))?.result);
    },

    async put(scan, visibility) {
      const { item, stored } = toItem(scan, visibility);
      const key = keyOf(item.pk, item.sk);
      const existing = table.get(key);
      if (existing !== undefined) {
        const readable = parseStoredResult(existing.result);
        if (readable !== undefined) return readable;
      }
      table.set(key, item);
      return stored;
    },

    async recentPublic(limit = LIMITS.maxHistoryScans) {
      const wanted = Math.max(0, Math.min(limit, LIMITS.maxHistoryScans));
      return [...table.values()]
        .filter((item) => item.gsi1pk === PUBLIC_PARTITION)
        .sort((a, b) => compareStrings(b.gsi1sk, a.gsi1sk))
        .flatMap((item) => parseStoredResult(item.result) ?? [])
        .slice(0, wanted);
    },

    async markReviewPosted(ref, headSha) {
      const key = keyOf(partitionKey(ref), sortKey(headSha, RULESET_VERSION));
      const item = table.get(key);
      if (item === undefined || item.reviewHeadSha !== undefined) return false;
      table.set(key, { ...item, reviewHeadSha: headSha });
      return true;
    },

    async releaseReview(ref, headSha) {
      const key = keyOf(partitionKey(ref), sortKey(headSha, RULESET_VERSION));
      const item = table.get(key);
      if (item === undefined || item.reviewHeadSha !== headSha) return;
      const { reviewHeadSha: _released, ...rest } = item;
      table.set(key, rest);
    },

    items: () => [...table.values()],
    reviewHeadSha: (ref, headSha) => table.get(keyOf(partitionKey(ref), sortKey(headSha, RULESET_VERSION)))?.reviewHeadSha,
  };
}
