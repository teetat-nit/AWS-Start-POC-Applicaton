import { PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Page } from '@happy-path/platform';
import { queryPage, stripKeys } from '@happy-path/platform/dynamodb';
import { paginate, type InMemoryIdentityDb } from '../storage/in-memory-db';
import type { AuditEntry } from './iam.entities';

/** Who changed what in IAM. Entries are append-only and expire after ~13 months. */
export abstract class AuditRepository {
  abstract record(entry: AuditEntry): Promise<void>;
  /** Newest first, for one calendar month ("YYYY-MM", UTC). */
  abstract list(month: string, limit?: number, cursor?: string): Promise<Page<AuditEntry>>;
}

const RETENTION_SECONDS = 400 * 24 * 3600;

export class InMemoryAuditRepository extends AuditRepository {
  constructor(private readonly db: InMemoryIdentityDb) {
    super();
  }

  record(entry: AuditEntry): Promise<void> {
    this.db.audit.push(structuredClone(entry));
    return Promise.resolve();
  }

  list(month: string, limit?: number, cursor?: string): Promise<Page<AuditEntry>> {
    // Newest first: key on the reversed insertion position (stable even within one millisecond).
    const total = this.db.audit.length;
    const keyed = this.db.audit
      .map((entry, index) => ({ entry, key: String(total - index).padStart(10, '0') }))
      .filter(({ entry }) => entry.at.startsWith(month));
    const page = paginate(keyed, (k) => k.key, limit, cursor);
    return Promise.resolve({ items: page.items.map((k) => k.entry), nextCursor: page.nextCursor });
  }
}

/** Partition per month (pk AUDIT#YYYY-MM, sk <ISO time>#<id>) keeps writes spread and reads cheap. */
export class DynamoDbAuditRepository extends AuditRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {
    super();
  }

  async record(entry: AuditEntry): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: `AUDIT#${entry.at.slice(0, 7)}`,
          sk: `${entry.at}#${entry.id}`,
          entity: 'AUDIT',
          ttl: Math.floor(Date.parse(entry.at) / 1000) + RETENTION_SECONDS,
          ...entry,
        },
      }),
    );
  }

  async list(month: string, limit?: number, cursor?: string): Promise<Page<AuditEntry>> {
    const page = await queryPage(
      this.db,
      {
        TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': `AUDIT#${month}` },
        ScanIndexForward: false,
      },
      limit,
      cursor,
    );
    return { items: page.items.map((i) => stripKeys(i) as unknown as AuditEntry), nextCursor: page.nextCursor };
  }
}
