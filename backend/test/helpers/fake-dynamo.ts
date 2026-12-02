/**
 * A fake DynamoDB document client for the store tests. It implements only the four commands the store may
 * use, and refuses everything else, including `Scan`. It is strict about what real DynamoDB is strict about:
 * - the 400 KB item limit (attribute names plus values),
 * - the exact condition and update expressions (a wrong string fails the test),
 * - a sparse index (items without `gsi1pk` are not in it),
 * - query pages that end at a size limit or `Limit` with a `LastEvaluatedKey`.
 */
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { CONDITIONS, GSI_NAME, type ScanItem } from "../../src/store/scans.js";

export const ITEM_LIMIT_BYTES = 400 * 1024;

type Item = Record<string, unknown>;

/** DynamoDB counts attribute names and values: strings by UTF-8 length, numbers by a few bytes. */
export function itemBytes(item: Item): number {
  let total = 0;
  for (const [name, value] of Object.entries(item)) {
    total += Buffer.byteLength(name, "utf8");
    total += typeof value === "string" ? Buffer.byteLength(value, "utf8") : 8;
  }
  return total;
}

function conditionFailed(): Error {
  return new ConditionalCheckFailedException({ message: "The conditional request failed", $metadata: {} });
}

export interface FakeDynamoOptions {
  /** Items per query page, to force pagination. Real pages end at 1 MB. */
  readonly pageItems?: number;
  /** Fail the next command with this error (once). */
  readonly failNextWith?: Error;
}

export interface FakeDynamo {
  readonly client: DynamoDBDocumentClient;
  /** Every command received, in order. */
  readonly commands: Array<{ name: string; input: Record<string, unknown> }>;
  /** The table: `pk|sk` to item. */
  readonly table: Map<string, Item>;
  failNext(error: Error): void;
}

export function createFakeDynamo(options: FakeDynamoOptions = {}): FakeDynamo {
  const table = new Map<string, Item>();
  const commands: FakeDynamo["commands"] = [];
  let failure = options.failNextWith;
  const keyOf = (pk: unknown, sk: unknown): string => `${String(pk)}|${String(sk)}`;

  const send = async (command: unknown): Promise<unknown> => {
    const named = command as { constructor: { name: string }; input: Record<string, unknown> };
    commands.push({ name: named.constructor.name, input: named.input });
    if (failure !== undefined) {
      const error = failure;
      failure = undefined;
      throw error;
    }

    if (command instanceof GetCommand) {
      const { Key, ConsistentRead } = command.input;
      if (ConsistentRead !== true) throw new Error("get must be a consistent read");
      return { Item: table.get(keyOf(Key?.["pk"], Key?.["sk"])) };
    }

    if (command instanceof PutCommand) {
      const { Item, ConditionExpression } = command.input;
      if (Item === undefined) throw new Error("put needs an Item");
      if (ConditionExpression !== undefined && ConditionExpression !== CONDITIONS.absent) throw new Error(`unexpected put condition: ${ConditionExpression}`);
      if (itemBytes(Item) > ITEM_LIMIT_BYTES) {
        const error = new Error("Item size has exceeded the maximum allowed size");
        error.name = "ValidationException";
        throw error;
      }
      const key = keyOf(Item["pk"], Item["sk"]);
      if (ConditionExpression !== undefined && table.has(key)) throw conditionFailed();
      table.set(key, { ...Item });
      return {};
    }

    if (command instanceof UpdateCommand) {
      const { Key, UpdateExpression, ConditionExpression, ExpressionAttributeValues } = command.input;
      const key = keyOf(Key?.["pk"], Key?.["sk"]);
      const item = table.get(key);
      if (UpdateExpression === "SET reviewHeadSha = :sha") {
        if (ConditionExpression !== CONDITIONS.reviewable) throw new Error(`unexpected update condition: ${ConditionExpression}`);
        if (item === undefined || item["reviewHeadSha"] !== undefined) throw conditionFailed();
        table.set(key, { ...item, reviewHeadSha: ExpressionAttributeValues?.[":sha"] });
        return {};
      }
      if (UpdateExpression === "REMOVE reviewHeadSha") {
        if (ConditionExpression !== CONDITIONS.reviewMarkedFor) throw new Error(`unexpected update condition: ${ConditionExpression}`);
        if (item === undefined || item["reviewHeadSha"] !== ExpressionAttributeValues?.[":sha"]) throw conditionFailed();
        const { reviewHeadSha: _removed, ...rest } = item;
        table.set(key, rest);
        return {};
      }
      throw new Error(`unexpected update: ${UpdateExpression}`);
    }

    if (command instanceof QueryCommand) {
      const input = command.input;
      if (input.IndexName !== GSI_NAME) throw new Error("history must query the sparse index");
      if (input.KeyConditionExpression !== "gsi1pk = :p" || input.ExpressionAttributeValues?.[":p"] !== "PUBLIC") throw new Error("unexpected key condition");
      if (input.ScanIndexForward !== false) throw new Error("history must read newest first");
      if (input.ProjectionExpression !== "#result" || input.ExpressionAttributeNames?.["#result"] !== "result") throw new Error("unexpected projection");

      const inIndex = [...table.values()]
        .filter((item) => item["gsi1pk"] !== undefined)
        .sort((a, b) => (String(a["gsi1sk"]) < String(b["gsi1sk"]) ? 1 : -1));
      const after = input.ExclusiveStartKey?.["gsi1sk"];
      const start = after === undefined ? 0 : inIndex.findIndex((item) => item["gsi1sk"] === after) + 1;
      const pageSize = Math.min(input.Limit ?? Infinity, options.pageItems ?? Infinity);
      const page = inIndex.slice(start, start + pageSize);
      const more = start + page.length < inIndex.length || (input.Limit !== undefined && page.length === input.Limit);
      const last = page[page.length - 1];
      return {
        Items: page.map((item) => ({ result: item["result"] })),
        ...(more && last !== undefined ? { LastEvaluatedKey: { gsi1pk: last["gsi1pk"], gsi1sk: last["gsi1sk"], pk: last["pk"], sk: last["sk"] } } : {}),
      };
    }

    throw new Error(`the fake DynamoDB does not allow ${named.constructor.name}`);
  };

  return {
    client: { send } as unknown as DynamoDBDocumentClient,
    commands,
    table,
    failNext: (error) => {
      failure = error;
    },
  };
}

export type { ScanItem };
