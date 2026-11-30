import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { isConditionalFailure, stripKeys } from '@happy-path/platform/dynamodb';
import type { InMemoryIdentityDb } from '../storage/in-memory-db';

/** A refresh token. Only its SHA-256 hash is stored, never the token itself. */
export interface Session {
  tokenHash: string;
  userId: string;
  /** Must equal the user's tokenVersion; bumping the user's version revokes every session. */
  tokenVersion: number;
  createdAt: string;
  expiresAt: string;
  /** Set when the token is exchanged. A second exchange = token theft (reuse detection). */
  usedAt?: string;
}

export abstract class SessionsRepository {
  abstract create(session: Session): Promise<void>;
  abstract find(tokenHash: string): Promise<Session | undefined>;
  /** Atomically marks the session used. False when it was already used (or does not exist). */
  abstract markUsed(tokenHash: string, at: string): Promise<boolean>;
  abstract delete(tokenHash: string): Promise<void>;
}

export class InMemorySessionsRepository extends SessionsRepository {
  constructor(private readonly db: InMemoryIdentityDb) {
    super();
  }

  create(session: Session): Promise<void> {
    this.db.sessions.set(session.tokenHash, { ...session });
    return Promise.resolve();
  }

  find(tokenHash: string): Promise<Session | undefined> {
    const session = this.db.sessions.get(tokenHash);
    return Promise.resolve(session ? { ...session } : undefined);
  }

  markUsed(tokenHash: string, at: string): Promise<boolean> {
    const session = this.db.sessions.get(tokenHash);
    if (!session || session.usedAt) return Promise.resolve(false);
    session.usedAt = at;
    return Promise.resolve(true);
  }

  delete(tokenHash: string): Promise<void> {
    this.db.sessions.delete(tokenHash);
    return Promise.resolve();
  }
}

/** SESSION#<hash> / SESSION, removed by DynamoDB TTL shortly after it expires. */
export class DynamoDbSessionsRepository extends SessionsRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {
    super();
  }

  async create(session: Session): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key(session.tokenHash),
          entity: 'SESSION',
          ttl: Math.floor(Date.parse(session.expiresAt) / 1000) + 24 * 3600, // keep a day for reuse detection
          ...session,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
  }

  async find(tokenHash: string): Promise<Session | undefined> {
    const { Item } = await this.db.send(
      new GetCommand({ TableName: this.tableName, Key: key(tokenHash), ConsistentRead: true }),
    );
    return Item ? (stripKeys(Item) as unknown as Session) : undefined;
  }

  async markUsed(tokenHash: string, at: string): Promise<boolean> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key(tokenHash),
          ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(usedAt)',
          UpdateExpression: 'SET usedAt = :at',
          ExpressionAttributeValues: { ':at': at },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      throw err;
    }
  }

  async delete(tokenHash: string): Promise<void> {
    await this.db.send(new DeleteCommand({ TableName: this.tableName, Key: key(tokenHash) }));
  }
}

const key = (tokenHash: string) => ({ pk: `SESSION#${tokenHash}`, sk: 'SESSION' });
