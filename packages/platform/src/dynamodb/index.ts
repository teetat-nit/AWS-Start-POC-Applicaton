/**
 * DynamoDB helpers shared by the services (import from "@happy-path/platform/dynamodb").
 * Kept off the package root so services that do not use DynamoDB do not load the AWS SDK.
 */
import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  type BatchGetCommandOutput,
  QueryCommand,
  type DynamoDBDocumentClient,
  type QueryCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { decodeCursor, encodeCursor, pageSize, type Page } from '../http/pagination';

/** Storage-only attributes stripped before items are returned to services. */
export const KEY_ATTRIBUTES = ['pk', 'sk', 'entity', 'gsi1pk', 'gsi1sk', 'ttl'] as const;

export type Item = Record<string, unknown>;

export function stripKeys(item: Item): Item {
  const copy = { ...item };
  for (const key of KEY_ATTRIBUTES) delete copy[key];
  return copy;
}

/** Codes per transaction item ("ConditionalCheckFailed", "None", ...), or undefined if not a cancellation. */
export function cancellationCodes(err: unknown): (string | undefined)[] | undefined {
  if (!(err instanceof TransactionCanceledException)) return undefined;
  return (err.CancellationReasons ?? []).map((r) => r.Code);
}

export function failedAt(codes: (string | undefined)[] | undefined, index: number): boolean {
  return codes?.[index] === 'ConditionalCheckFailed';
}

export function isConditionalFailure(err: unknown): boolean {
  return (
    err instanceof ConditionalCheckFailedException ||
    (cancellationCodes(err) ?? []).some((code) => code === 'ConditionalCheckFailed')
  );
}

/** DynamoDB string sets come back as Set; missing attributes mean "empty". */
export function toStringArray(value: unknown): string[] {
  if (value instanceof Set) return [...(value as Set<string>)].sort();
  if (Array.isArray(value)) return (value as string[]).slice().sort();
  return [];
}

/** One page of a Query, with an opaque cursor. */
export async function queryPage(
  db: DynamoDBDocumentClient,
  input: QueryCommandInput,
  limit: number | undefined,
  cursor: string | undefined,
): Promise<Page<Item>> {
  const { Items, LastEvaluatedKey } = await db.send(
    new QueryCommand({ ...input, Limit: pageSize(limit), ExclusiveStartKey: decodeCursor(cursor) }),
  );
  return { items: Items ?? [], nextCursor: encodeCursor(LastEvaluatedKey) };
}

/** BatchGet in chunks of 100, retrying unprocessed keys (throttling) a few times. */
export async function batchGetAll(
  db: DynamoDBDocumentClient,
  tableName: string,
  keys: Array<{ pk: string; sk: string }>,
): Promise<Item[]> {
  const results: Item[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    let pending: Record<string, unknown>[] | undefined = keys.slice(i, i + 100);
    for (let attempt = 0; pending && pending.length > 0 && attempt < 5; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
      const out: BatchGetCommandOutput = await db.send(new BatchGetCommand({ RequestItems: { [tableName]: { Keys: pending } } }));
      results.push(...(out.Responses?.[tableName] ?? []));
      pending = out.UnprocessedKeys?.[tableName]?.Keys;
    }
    if (pending && pending.length > 0) throw new Error('DynamoDB BatchGet did not complete (throttled)');
  }
  return results;
}
