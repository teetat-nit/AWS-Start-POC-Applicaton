import { InvalidRequestError } from './errors';

export interface Page<T> {
  items: T[];
  /** Pass back as `cursor` to get the next page. Absent on the last page. */
  nextCursor?: string;
}

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

export function pageSize(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE_SIZE;
  return Math.min(Math.max(1, Math.trunc(limit)), MAX_PAGE_SIZE);
}

/** Opaque cursor for a DynamoDB LastEvaluatedKey (or an in-memory offset key). */
export function encodeCursor(key: Record<string, unknown> | undefined): string | undefined {
  return key ? Buffer.from(JSON.stringify(key)).toString('base64url') : undefined;
}

/** Only flat string/number values are accepted, so a cursor cannot smuggle in anything else. */
export function decodeCursor(cursor: string | undefined): Record<string, string | number> | undefined {
  if (!cursor) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.values(value).every((v) => typeof v === 'string' || typeof v === 'number')
    ) {
      return value as Record<string, string | number>;
    }
  } catch {
    // fall through
  }
  throw new InvalidRequestError('Invalid pagination cursor');
}

/** Cursor pagination over an in-memory list (local dev / tests), sorted by a unique string `key`. */
export function paginateInMemory<T>(items: T[], key: (item: T) => string, limit?: number, cursor?: string): Page<T> {
  const size = pageSize(limit);
  const sorted = [...items].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const after = decodeCursor(cursor)?.k;
  const start = typeof after === 'string' ? sorted.findIndex((item) => key(item) > after) : 0;
  const slice = start < 0 ? [] : sorted.slice(start, start + size);
  const last = slice.at(-1);
  const hasMore = start >= 0 && start + size < sorted.length;
  return { items: slice.map((i) => structuredClone(i)), nextCursor: hasMore && last ? encodeCursor({ k: key(last) }) : undefined };
}
