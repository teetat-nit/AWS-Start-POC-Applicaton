import {
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { NotFoundError, type Page } from '@happy-path/platform';
import { EmailAlreadyRegisteredError } from '../common/errors';
import { isConditionalFailure, queryPage, stripKeys, toStringArray, type Item } from '@happy-path/platform/dynamodb';
import type { User, UserStatus } from './user.entity';
import { UsersRepository } from './users.repository';

/**
 * Items in the identity table (pk + sk), see docs/architecture.md "Data model":
 *   USER#<id>      / PROFILE  the user (gsi1: USERS / <email> for the admin list)
 *   EMAIL#<email>  / EMAIL    { userId }  unique email (conditional write)
 *   GOOGLE#<sub>   / GOOGLE   { userId }  one user per Google account
 * Writes that touch several items are transactions, so pointers and profiles never disagree.
 */
export class DynamoDbUsersRepository extends UsersRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {
    super();
  }

  async findById(id: string): Promise<User | undefined> {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tableName, Key: userKey(id) }));
    return Item ? fromItem(Item) : undefined;
  }

  findByEmail(email: string): Promise<User | undefined> {
    return this.findViaPointer({ pk: `EMAIL#${email}`, sk: 'EMAIL' });
  }

  findByGoogleId(googleId: string): Promise<User | undefined> {
    return this.findViaPointer({ pk: `GOOGLE#${googleId}`, sk: 'GOOGLE' });
  }

  async create(user: User): Promise<void> {
    const { roleIds: _r, groupIds: _g, ...profile } = user; // memberships are written by RbacRepository
    const items: Item[] = [
      { ...userKey(user.id), entity: 'USER', gsi1pk: 'USERS', gsi1sk: user.email, ...profile },
      { pk: `EMAIL#${user.email}`, sk: 'EMAIL', userId: user.id },
      ...(user.googleId ? [{ pk: `GOOGLE#${user.googleId}`, sk: 'GOOGLE', userId: user.id }] : []),
    ];
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: items.map((Item) => ({
            Put: { TableName: this.tableName, Item, ConditionExpression: 'attribute_not_exists(pk)' },
          })),
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) throw new EmailAlreadyRegisteredError();
      throw err;
    }
  }

  async linkGoogle(userId: string, googleId: string, avatarUrl?: string): Promise<User> {
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: { pk: `GOOGLE#${googleId}`, sk: 'GOOGLE', userId },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: userKey(userId),
                ConditionExpression: 'attribute_exists(pk)',
                UpdateExpression: 'SET googleId = :g, updatedAt = :now, avatarUrl = if_not_exists(avatarUrl, :a)',
                ExpressionAttributeValues: {
                  ':g': googleId,
                  ':now': new Date().toISOString(),
                  ':a': avatarUrl ?? null,
                },
              },
            },
          ],
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) throw new EmailAlreadyRegisteredError();
      throw err;
    }
    const user = await this.findById(userId);
    if (!user) throw new NotFoundError('User', userId);
    return user;
  }

  async list(limit?: number, cursor?: string): Promise<Page<User>> {
    const page = await queryPage(
      this.db,
      {
        TableName: this.tableName,
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :p',
        ExpressionAttributeValues: { ':p': 'USERS' },
      },
      limit,
      cursor,
    );
    return { items: page.items.map(fromItem), nextCursor: page.nextCursor };
  }

  async setStatus(id: string, status: UserStatus): Promise<User> {
    try {
      const { Attributes } = await this.db.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: userKey(id),
          ConditionExpression: 'attribute_exists(pk)',
          UpdateExpression:
            status === 'disabled'
              ? 'SET #s = :s, updatedAt = :now ADD tokenVersion :one'
              : 'SET #s = :s, updatedAt = :now',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: {
            ':s': status,
            ':now': new Date().toISOString(),
            ...(status === 'disabled' ? { ':one': 1 } : {}),
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return fromItem(Attributes ?? {});
    } catch (err) {
      if (isConditionalFailure(err)) throw new NotFoundError('User', id);
      throw err;
    }
  }

  async bumpTokenVersion(id: string): Promise<void> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: userKey(id),
          ConditionExpression: 'attribute_exists(pk)',
          UpdateExpression: 'ADD tokenVersion :one',
          ExpressionAttributeValues: { ':one': 1 },
        }),
      );
    } catch (err) {
      if (!isConditionalFailure(err)) throw err; // unknown user: nothing to revoke
    }
  }

  private async findViaPointer(key: { pk: string; sk: string }): Promise<User | undefined> {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tableName, Key: key }));
    const userId = Item?.userId as string | undefined;
    return userId ? this.findById(userId) : undefined;
  }
}

export const userKey = (id: string) => ({ pk: `USER#${id}`, sk: 'PROFILE' });

function fromItem(item: Item): User {
  const rest = stripKeys(item) as unknown as User & { avatarUrl?: string | null };
  const user: User = {
    ...rest,
    status: rest.status ?? 'active',
    roleIds: toStringArray(item.roleIds),
    groupIds: toStringArray(item.groupIds),
    tokenVersion: typeof rest.tokenVersion === 'number' ? rest.tokenVersion : 0,
    avatarUrl: rest.avatarUrl ?? undefined,
  };
  if (user.avatarUrl === undefined) delete user.avatarUrl;
  return user;
}
