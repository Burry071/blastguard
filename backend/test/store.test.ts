import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RULESET_VERSION, ScanResultSchema, type ScanResult } from "../src/contracts.js";
import { LIMITS } from "../src/limits.js";
import { MAX_RESULT_BYTES, clip, fitForStorage, serializedBytes } from "../src/store/fit.js";
import { createMemoryScanStore } from "../src/store/memory.js";
import { createDynamoScanStore, expiresAtFor, partitionKey, sortKey, toItem, type ScanStore } from "../src/store/scans.js";
import { ITEM_LIMIT_BYTES, createFakeDynamo, itemBytes } from "./helpers/fake-dynamo.js";
import { BASE_SHA, HEAD_SHA, at, hugeScan, scanId, scanResult, text, type TextKind } from "./helpers/scan.js";

const TABLE = "blastguard-scans";
const REF = { owner: "acme", repo: "shop", number: 42 };

/** A scan of a different PR, so several can sit in one table. */
function scanOf(n: number, over: Partial<ScanResult> = {}): ScanResult {
  const base = scanResult();
  return scanResult({
    scanId: scanId(n),
    createdAt: at(n),
    pr: { ...base.pr, number: n, headSha: n.toString(16).padStart(40, "0"), url: `https://github.com/Acme/Shop/pull/${n}` },
    ...over,
  });
}

// ---- Behavior that both implementations must share ---------------------------------------------------------------

const implementations: Array<[string, () => { store: ScanStore }]> = [
  ["in-memory fake", () => ({ store: createMemoryScanStore() })],
  ["DynamoDB (fake client)", () => ({ store: createDynamoScanStore({ client: createFakeDynamo({ pageItems: 3 }).client, tableName: TABLE }) })],
];

describe.each(implementations)("ScanStore: %s", (_name, make) => {
  it("stores a scan and reads it back for the same PR, head commit, and ruleset", async () => {
    const { store } = make();
    const scan = scanResult();
    expect(await store.get(REF, HEAD_SHA)).toBeUndefined();
    expect(await store.put(scan, "public")).toEqual(scan);
    expect(await store.get(REF, HEAD_SHA)).toEqual(scan);
    expect(await store.get({ owner: "ACME", repo: "SHOP", number: 42 }, HEAD_SHA)).toEqual(scan); // owner and repo are case-insensitive
  });

  it("misses for another commit, another PR, or another repository", async () => {
    const { store } = make();
    await store.put(scanResult(), "public");
    expect(await store.get(REF, "c".repeat(40))).toBeUndefined();
    expect(await store.get({ ...REF, number: 43 }, HEAD_SHA)).toBeUndefined();
    expect(await store.get({ ...REF, repo: "other" }, HEAD_SHA)).toBeUndefined();
  });

  it("keeps the first scan of a commit: a second put returns the stored one and writes nothing", async () => {
    const { store } = make();
    const first = scanResult({ scanId: scanId(1), createdAt: at(0) });
    const second = scanResult({ scanId: scanId(2), createdAt: at(5), verdict: { decision: "PASS", summary: "second", source: "deterministic" } });
    expect(await store.put(first, "public")).toEqual(first);
    expect(await store.put(second, "public")).toEqual(first);
    expect(await store.get(REF, HEAD_SHA)).toEqual(first);
    expect((await store.recentPublic()).map((s) => s.scanId)).toEqual([scanId(1)]);
  });

  it("converges concurrent scans of one commit on a single stored result", async () => {
    const { store } = make();
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => store.put(scanResult({ scanId: scanId(n), createdAt: at(n) }), "public")));
    expect(new Set(results.map((r) => r.scanId)).size).toBe(1);
    expect((await store.get(REF, HEAD_SHA))?.scanId).toBe(results[0]?.scanId);
  });

  it("lists public scans newest first, at most 20", async () => {
    const { store } = make();
    for (const n of [3, 1, 25, 2, 7]) await store.put(scanOf(n), "public");
    expect((await store.recentPublic()).map((s) => s.pr.number)).toEqual([25, 7, 3, 2, 1]);
    expect((await store.recentPublic(2)).map((s) => s.pr.number)).toEqual([25, 7]);
    expect(await store.recentPublic(0)).toEqual([]);
  });

  it("caps history at 20 even when asked for more, reading across pages", async () => {
    const { store } = make();
    for (let n = 1; n <= 30; n++) await store.put(scanOf(n), "public");
    const scans = await store.recentPublic(500);
    expect(scans).toHaveLength(LIMITS.maxHistoryScans);
    expect(scans.map((s) => s.pr.number)).toEqual(Array.from({ length: 20 }, (_, i) => 30 - i));
  });

  it("returns an empty list when there are no scans", async () => {
    const { store } = make();
    expect(await store.recentPublic()).toEqual([]);
  });

  it("never lists a private scan, though it can still be fetched by its PR (Requirement 2.9)", async () => {
    const { store } = make();
    await store.put(scanOf(1), "public");
    await store.put(scanOf(2), "private");
    await store.put(scanOf(3), "public");
    expect((await store.recentPublic()).map((s) => s.pr.number)).toEqual([3, 1]);
    expect((await store.get({ ...REF, number: 2 }, (2).toString(16).padStart(40, "0")))?.pr.number).toBe(2);
  });

  it("marks a review posted exactly once per head commit", async () => {
    const { store } = make();
    expect(await store.markReviewPosted(REF, HEAD_SHA)).toBe(false); // no scan stored yet
    await store.put(scanResult(), "private");
    expect(await store.markReviewPosted(REF, HEAD_SHA)).toBe(true);
    expect(await store.markReviewPosted(REF, HEAD_SHA)).toBe(false);
    expect(await store.markReviewPosted(REF, "c".repeat(40))).toBe(false); // another commit has no scan
  });

  it("lets only one of many concurrent workers post the review", async () => {
    const { store } = make();
    await store.put(scanResult(), "public");
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => store.markReviewPosted(REF, HEAD_SHA)));
    expect(outcomes.filter(Boolean)).toHaveLength(1);
  });

  it("stores a result that is within every contract limit as it is", async () => {
    const { store } = make();
    const scan = scanResult();
    expect(await store.put(scan, "public")).toEqual(scan);
  });
});

// ---- The DynamoDB implementation: what it sends ------------------------------------------------------------------------------

describe("DynamoDB item format", () => {
  it("writes the documented keys, a sparse index entry for public repositories only, and a 90-day TTL", () => {
    const scan = scanResult();
    const pub = toItem(scan, "public").item;
    expect(pub).toMatchObject({
      pk: "PR#acme/shop#42",
      sk: `SHA#${HEAD_SHA}#R${RULESET_VERSION}`,
      gsi1pk: "PUBLIC",
      gsi1sk: `${scan.createdAt}#${scan.scanId}`,
      scanId: scan.scanId,
      createdAt: scan.createdAt,
      source: "api",
      visibility: "public",
    });
    expect(pub.expiresAt).toBe(Math.floor(Date.parse(scan.createdAt) / 1000) + 90 * 86_400);
    expect(JSON.parse(pub.result)).toEqual(scan);

    const priv = toItem(scan, "private").item;
    expect(priv.visibility).toBe("private");
    expect("gsi1pk" in priv).toBe(false); // absent, so the item is not in the sparse index
    expect(priv.gsi1sk).toBe(pub.gsi1sk);
  });

  it("builds keys from lowercased names, and the sort key from the SHA and ruleset", () => {
    expect(partitionKey({ owner: "ACME", repo: "Shop", number: 7 })).toBe("PR#acme/shop#7");
    expect(sortKey(HEAD_SHA)).toBe(`SHA#${HEAD_SHA}#R${RULESET_VERSION}`);
    expect(sortKey(HEAD_SHA, 99)).toBe(`SHA#${HEAD_SHA}#R99`);
    expect(expiresAtFor("1970-01-02T00:00:00.000Z")).toBe(86_400 + 90 * 86_400);
  });

  it("never invalidates a newer ruleset's scan with an older one: the version is in the key", async () => {
    const { client } = createFakeDynamo();
    const store = createDynamoScanStore({ client, tableName: TABLE });
    await store.put(scanResult({ rulesetVersion: RULESET_VERSION - 1 }), "public");
    expect(await store.get(REF, HEAD_SHA)).toBeUndefined(); // only the current ruleset is a cache hit
  });

  it("uses one conditional put, a consistent get, and a single Query on gsi1, and never a table Scan", async () => {
    const fake = createFakeDynamo();
    const store = createDynamoScanStore({ client: fake.client, tableName: TABLE });
    await store.put(scanResult(), "public");
    await store.get(REF, HEAD_SHA);
    await store.recentPublic();
    await store.markReviewPosted(REF, HEAD_SHA);

    expect(fake.commands.map((c) => c.name)).toEqual(["PutCommand", "GetCommand", "QueryCommand", "UpdateCommand"]);
    expect(fake.commands[0]?.input).toMatchObject({ TableName: TABLE, ConditionExpression: "attribute_not_exists(pk)" });
    expect(fake.commands[1]?.input).toMatchObject({ ConsistentRead: true, Key: { pk: "PR#acme/shop#42", sk: `SHA#${HEAD_SHA}#R${RULESET_VERSION}` } });
    expect(fake.commands[2]?.input).toMatchObject({ IndexName: "gsi1", KeyConditionExpression: "gsi1pk = :p", ScanIndexForward: false, Limit: 20 });
    expect(fake.commands[3]?.input).toMatchObject({ UpdateExpression: "SET reviewHeadSha = :sha", ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(reviewHeadSha)" });
    expect(fake.commands.some((c) => c.name === "ScanCommand")).toBe(false);
  });

  it("reads the winner after a lost race, with a consistent read", async () => {
    const fake = createFakeDynamo();
    const store = createDynamoScanStore({ client: fake.client, tableName: TABLE });
    await store.put(scanResult({ scanId: scanId(1) }), "public");
    fake.commands.length = 0;
    await store.put(scanResult({ scanId: scanId(2) }), "public");
    expect(fake.commands.map((c) => c.name)).toEqual(["PutCommand", "GetCommand"]);
    expect(fake.commands[1]?.input["ConsistentRead"]).toBe(true);
  });

  it("replaces an item it cannot read back, instead of failing the scan forever", async () => {
    const fake = createFakeDynamo();
    const store = createDynamoScanStore({ client: fake.client, tableName: TABLE });
    await store.put(scanResult({ scanId: scanId(1) }), "public");
    const key = [...fake.table.keys()][0] as string;
    fake.table.set(key, { ...(fake.table.get(key) as object), result: '{"not":"a scan"}' });

    expect(await store.get(REF, HEAD_SHA)).toBeUndefined(); // unreadable counts as a miss
    const replaced = await store.put(scanResult({ scanId: scanId(2) }), "public");
    expect(replaced.scanId).toBe(scanId(2));
    expect((await store.get(REF, HEAD_SHA))?.scanId).toBe(scanId(2));
  });

  it("skips damaged items in history instead of failing the endpoint", async () => {
    const fake = createFakeDynamo();
    const store = createDynamoScanStore({ client: fake.client, tableName: TABLE });
    for (const n of [1, 2, 3]) await store.put(scanOf(n), "public");
    const damaged = [...fake.table.entries()].find(([, item]) => item["scanId"] === scanId(2)) as [string, Record<string, unknown>];
    fake.table.set(damaged[0], { ...damaged[1], result: "not json at all" });
    expect((await store.recentPublic()).map((s) => s.pr.number)).toEqual([3, 1]);
  });

  it("lets other DynamoDB errors through, and treats only a conditional failure as a lost race", async () => {
    const fake = createFakeDynamo();
    const store = createDynamoScanStore({ client: fake.client, tableName: TABLE });
    const throttled = Object.assign(new Error("slow down"), { name: "ProvisionedThroughputExceededException" });
    fake.failNext(throttled);
    await expect(store.put(scanResult(), "public")).rejects.toBe(throttled);
    fake.failNext(throttled);
    await expect(store.markReviewPosted(REF, HEAD_SHA)).rejects.toBe(throttled);
    fake.failNext(new ConditionalCheckFailedException({ message: "x", $metadata: {} }));
    expect(await store.markReviewPosted(REF, HEAD_SHA)).toBe(false);
  });
});

// ---- Never over 400 KB (the fix) ------------------------------------------------------------------------------------------------

describe("fitForStorage: a result can never breach DynamoDB's item limit", () => {
  const kinds: TextKind[] = ["plain", "control", "emoji"];

  it("leaves a normal result exactly as it is", () => {
    const scan = scanResult();
    expect(fitForStorage(scan)).toEqual(scan);
    expect(fitForStorage(scan).limits).toEqual({ truncated: false });
  });

  it.each(kinds)("fits the worst case the contract allows, with %s text, and keeps it a valid result", (kind) => {
    for (const pathLength of [60, 120, 1000, 4000]) {
      const huge = hugeScan({ changedFiles: LIMITS.maxChangedFilesListed, pathLength, findings: 50, kind });
      expect(ScanResultSchema.safeParse(huge).success).toBe(true); // the schema alone lets this through
      const fitted = fitForStorage(huge);
      expect(serializedBytes(fitted), `${kind} ${pathLength}`).toBeLessThanOrEqual(MAX_RESULT_BYTES);
      expect(ScanResultSchema.safeParse(fitted).success).toBe(true);
    }
  });

  it("measures what the contract alone allows: a result that passes the schema can exceed 400 KB", () => {
    const huge = hugeScan({ changedFiles: 0, pathLength: 120, findings: 50, kind: "control" });
    expect(ScanResultSchema.safeParse(huge).success).toBe(true);
    expect(serializedBytes(huge)).toBeGreaterThan(ITEM_LIMIT_BYTES);
    const fitted = fitForStorage(huge);
    expect(serializedBytes(fitted)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(MAX_RESULT_BYTES).toBeLessThan(ITEM_LIMIT_BYTES / 2 + 1);
  });

  it("caps a PR with thousands of changed files to the listed maximum and reports the true total", () => {
    const manyFiles = scanResult({
      blastRadius: {
        changedFiles: Array.from({ length: 3000 }, (_, i) => ({ path: `src/generated/file-${String(i).padStart(4, "0")}.ts`, status: "modified" as const })),
        totalChangedFiles: 3000,
        impacted: [],
        totalImpacted: 0,
      },
    });
    const fitted = fitForStorage(manyFiles);
    expect(fitted.blastRadius.changedFiles).toHaveLength(LIMITS.maxChangedFilesListed);
    expect(fitted.blastRadius.changedFiles[0]?.path).toBe("src/generated/file-0000.ts");
    expect(fitted.blastRadius.totalChangedFiles).toBe(3000);
    expect(serializedBytes(fitted)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(fitted.limits.truncated).toBe(false); // a shorter listing is not a lost analysis
    expect(ScanResultSchema.safeParse(fitted).success).toBe(true);
  });

  it("trims in a fixed order and says so: file lists first, then source lines, then lists, then findings", () => {
    // 600-character paths: 500 changed and 200 impacted files are far over budget, but 100 and 50 fit.
    const first = fitForStorage(hugeScan({ changedFiles: 500, pathLength: 600, findings: 5, kind: "plain" }));
    expect(first.limits.truncated).toBe(true);
    expect(first.limits.reason).toContain("file lists shortened to 100 changed and 50 impacted");
    expect(first.blastRadius.changedFiles).toHaveLength(100);
    expect(first.blastRadius.impacted).toHaveLength(50);
    expect(first.findings).toHaveLength(5);

    // Control characters in the findings (6 bytes each when escaped) with no file lists to trim: the source lines go.
    const second = fitForStorage(hugeScan({ changedFiles: 0, pathLength: 120, findings: 50, kind: "control", impacted: 20 }));
    expect(second.limits.reason).toContain("source lines and replacements omitted");
    expect(second.findings.every((f) => f.evidence === undefined && f.fix.replacement === undefined)).toBe(true);
    expect(second.findings.every((f) => f.fix.instruction.length > 0)).toBe(true);
  });

  it("drops the fewest, lowest-priority findings as a last resort, and never changes the verdict, KPIs, or totals", () => {
    const huge = hugeScan({ changedFiles: 500, pathLength: 4000, findings: 50, kind: "control" });
    const fitted = fitForStorage(huge);
    expect(serializedBytes(fitted)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(fitted.findings.length).toBeLessThan(50);
    expect(fitted.findings.map((f) => f.id)).toEqual(huge.findings.slice(0, fitted.findings.length).map((f) => f.id)); // a prefix: most severe kept
    expect(fitted.limits.truncated).toBe(true);
    expect(fitted.limits.reason).toMatch(/\d+ lowest-priority findings? omitted to fit the size limit/);
    expect(fitted.verdict.decision).toBe(huge.verdict.decision);
    expect(fitted.kpis).toEqual(huge.kpis);
    expect(fitted.blastRadius.totalChangedFiles).toBe(huge.blastRadius.totalChangedFiles);
    expect(fitted.blastRadius.totalImpacted).toBe(huge.blastRadius.totalImpacted);
    // As few as possible: a budget equal to the fitted size keeps the same findings, one byte less keeps fewer.
    const exact = serializedBytes(fitted);
    expect(fitForStorage(huge, exact).findings).toHaveLength(fitted.findings.length);
    expect(fitForStorage(huge, exact - 1).findings.length).toBeLessThan(fitted.findings.length);
  });

  it("keeps the size budget exactly, including at the boundary", () => {
    const base = fitForStorage(hugeScan({ changedFiles: 500, pathLength: 4000, findings: 50, kind: "control" }));
    for (const budget of [serializedBytes(base), serializedBytes(base) + 1, 60_000, 30_000, 20_000]) {
      const fitted = fitForStorage(hugeScan({ changedFiles: 500, pathLength: 4000, findings: 50, kind: "control" }), budget);
      expect(serializedBytes(fitted), `budget ${budget}`).toBeLessThanOrEqual(budget);
      expect(ScanResultSchema.safeParse(fitted).success).toBe(true);
    }
  });

  it("clips an over-long field cleanly, never splitting an emoji, and drops a too-long replacement instead of cutting it", () => {
    const long = scanResult({
      pr: { ...scanResult().pr, title: `${"x".repeat(510)}\u{1F600}\u{1F600}\u{1F600}` },
      verdict: { decision: "REVIEW", summary: "s".repeat(5000), source: "deterministic" },
      limits: { truncated: true, reason: "r".repeat(2000) },
      findings: [
        {
          ...(scanResult().findings[0] as ScanResult["findings"][number]),
          evidence: "e".repeat(900),
          fix: { instruction: "i".repeat(900), replacement: "r".repeat(3000), source: "rule" },
        },
      ],
    });
    const fitted = fitForStorage(long);
    // The cut at 511 units would land inside the first emoji, so the whole emoji goes: 510 characters and an ellipsis.
    expect(fitted.pr.title).toBe(`${"x".repeat(510)}\u2026`);
    expect(fitted.pr.title).toHaveLength(511);
    expect(JSON.stringify(fitted)).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i); // no lone high surrogate
    expect(fitted.verdict.summary).toHaveLength(1200);
    expect(fitted.limits.reason).toHaveLength(500);
    expect(fitted.findings[0]?.evidence).toHaveLength(300);
    expect(fitted.findings[0]?.fix.instruction).toHaveLength(500);
    expect(fitted.findings[0]?.fix.replacement).toBeUndefined();
    expect(ScanResultSchema.safeParse(fitted).success).toBe(true);
  });

  it("clip never exceeds its limit and never leaves half of a surrogate pair", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 200 }), fc.integer({ min: 2, max: 120 }), (value, max) => {
        const clipped = clip(value, max);
        expect(clipped.length).toBeLessThanOrEqual(max);
        if (value.length <= max) expect(clipped).toBe(value);
        const withoutEllipsis = clipped.endsWith("\u2026") && value.length > max ? clipped.slice(0, -1) : clipped;
        const lastUnit = withoutEllipsis.charCodeAt(withoutEllipsis.length - 1);
        if (value.length > max) expect(lastUnit >= 0xd800 && lastUnit <= 0xdbff).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  it("holds for any mix of sizes (property)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 500 }),
        fc.constantFrom(20, 120, 1000, 4000),
        fc.integer({ min: 0, max: 50 }),
        fc.constantFrom(...kinds),
        fc.integer({ min: 0, max: 200 }),
        (changedFiles, pathLength, findings, kind, impacted) => {
          const input = hugeScan({ changedFiles, pathLength, findings, kind, impacted });
          const fitted = fitForStorage(input);
          expect(serializedBytes(fitted)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
          expect(ScanResultSchema.safeParse(fitted).success).toBe(true);
          expect(fitted.verdict.decision).toBe(input.verdict.decision);
          expect(fitted.kpis).toEqual(input.kpis);
          expect(fitForStorage(input)).toEqual(fitted); // deterministic
        },
      ),
      { numRuns: 80 },
    );
  });

  it("writes an item DynamoDB accepts for the worst case, through the real store path", async () => {
    for (const kind of kinds) {
      const fake = createFakeDynamo();
      const store = createDynamoScanStore({ client: fake.client, tableName: TABLE });
      const huge = hugeScan({ changedFiles: 500, pathLength: 4000, findings: 50, kind });
      const stored = await store.put(huge, "public"); // the fake throws on an item over 400 KB, as DynamoDB does
      const [item] = [...fake.table.values()];
      expect(itemBytes(item as Record<string, unknown>), kind).toBeLessThan(ITEM_LIMIT_BYTES);
      expect(await store.get(stored.pr, stored.pr.headSha)).toEqual(stored);
      expect((await store.recentPublic())[0]).toEqual(stored);
    }
  });

  it("returns the fitted result from put, so what the caller sees is what is stored", async () => {
    const store = createMemoryScanStore();
    const huge = hugeScan({ changedFiles: 500, pathLength: 4000, findings: 50, kind: "control" });
    const stored = await store.put(huge, "public");
    expect(stored).toEqual(fitForStorage(huge));
    expect(await store.get(stored.pr, stored.pr.headSha)).toEqual(stored);
  });

  it("holds the budget for a history page of 20 worst-case scans, which must fit one Lambda response", () => {
    const worst = fitForStorage(hugeScan({ changedFiles: 500, pathLength: 1000, findings: 50, kind: "control" }));
    expect(serializedBytes(worst) * 20).toBeLessThan(6 * 1024 * 1024);
  });

  it("ignores the budget helper's unused inputs: a plain string fixture round-trips", () => {
    expect(text("plain", 3)).toBe("xxx");
    expect(text("emoji", 5)).toBe("\u{1F600}\u{1F600}x");
    expect(BASE_SHA).toHaveLength(40);
  });
});
