import {
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ConflictError, NotFoundError, type Page } from '@happy-path/platform';
import {
  batchGetAll,
  cancellationCodes,
  failedAt,
  isConditionalFailure,
  queryPage,
  stripKeys,
  toStringArray,
  type Item,
} from '@happy-path/platform/dynamodb';
import { userKey } from '../users/dynamodb-users.repository';
import { nameKey, type Group, type Role } from './iam.entities';
import { RbacRepository } from './rbac.repository';

/**
 * Items in the identity table (pk / sk):
 *   ROLE#<id>        / ROLE                     role (gsi1: ROLES / <name>)
 *   ROLENAME#<name>  / ROLENAME                 { roleId }  unique role names
 *   ROLE#<id>        / ASSIGNED#USER#<userId>   role assigned to a user
 *   ROLE#<id>        / ASSIGNED#GROUP#<groupId> role assigned to a group
 *   GROUP#<id>       / GROUP                    group (gsi1: GROUPS / <name>)
 *   GROUPNAME#<name> / GROUPNAME                { groupId }  unique group names
 *   GROUP#<id>       / MEMBER#<userId>          membership
 * The user item keeps roleIds / groupIds string sets so permissions resolve with two BatchGets.
 */
export class DynamoDbRbacRepository extends RbacRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {
    super();
  }

  // ---------- Roles ----------

  async createRole(role: Role): Promise<void> {
    const key = nameKey(role.name);
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            this.put({ ...roleKey(role.id), entity: 'ROLE', gsi1pk: 'ROLES', gsi1sk: key, ...role }),
            this.put({ ...roleNameKey(key), roleId: role.id }),
          ],
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) throw new ConflictError(`A role named "${role.name}" already exists`);
      throw err;
    }
  }

  async upsertSystemRole(role: Omit<Role, 'assignmentCount' | 'createdAt' | 'updatedAt'>): Promise<void> {
    const now = new Date().toISOString();
    const key = nameKey(role.name);
    await this.db.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: roleKey(role.id),
        UpdateExpression:
          'SET #n = :n, description = :d, #p = :p, #sys = :t, entity = :e, gsi1pk = :g, gsi1sk = :k, id = :id, ' +
          'updatedAt = :now, createdAt = if_not_exists(createdAt, :now), assignmentCount = if_not_exists(assignmentCount, :zero)',
        ExpressionAttributeNames: { '#n': 'name', '#p': 'permissions', '#sys': 'system' },
        ExpressionAttributeValues: {
          ':n': role.name,
          ':d': role.description,
          ':p': role.permissions,
          ':t': true,
          ':e': 'ROLE',
          ':g': 'ROLES',
          ':k': key,
          ':id': role.id,
          ':now': now,
          ':zero': 0,
        },
      }),
    );
    await this.db.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: roleNameKey(key),
        UpdateExpression: 'SET roleId = :id',
        ExpressionAttributeValues: { ':id': role.id },
      }),
    );
  }

  async getRole(id: string): Promise<Role | undefined> {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tableName, Key: roleKey(id) }));
    return Item ? toRole(Item) : undefined;
  }

  async getRoles(ids: string[]): Promise<Role[]> {
    const items = await batchGetAll(this.db, this.tableName, [...new Set(ids)].map(roleKey));
    return items.map(toRole);
  }

  async listRoles(limit?: number, cursor?: string): Promise<Page<Role>> {
    const page = await this.listByType('ROLES', limit, cursor);
    return { items: page.items.map(toRole), nextCursor: page.nextCursor };
  }

  async updateRole(role: Role, previousName: string): Promise<void> {
    const key = nameKey(role.name);
    const update = {
      Update: {
        TableName: this.tableName,
        Key: roleKey(role.id),
        ConditionExpression: 'attribute_exists(pk)',
        UpdateExpression: 'SET #n = :n, description = :d, #p = :p, updatedAt = :u, gsi1sk = :k',
        ExpressionAttributeNames: { '#n': 'name', '#p': 'permissions' },
        ExpressionAttributeValues: {
          ':n': role.name,
          ':d': role.description,
          ':p': role.permissions,
          ':u': role.updatedAt,
          ':k': key,
        },
      },
    };
    const renamed = key !== nameKey(previousName);
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: renamed
            ? [
                update,
                { Delete: { TableName: this.tableName, Key: roleNameKey(nameKey(previousName)) } },
                this.put({ ...roleNameKey(key), roleId: role.id }),
              ]
            : [update],
        }),
      );
    } catch (err) {
      const codes = cancellationCodes(err);
      if (failedAt(codes, 0)) throw new NotFoundError('Role', role.id);
      if (failedAt(codes, 2)) throw new ConflictError(`A role named "${role.name}" already exists`);
      throw err;
    }
  }

  async deleteRole(role: Role): Promise<void> {
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: this.tableName,
                Key: roleKey(role.id),
                ConditionExpression: 'attribute_not_exists(assignmentCount) OR assignmentCount = :zero',
                ExpressionAttributeValues: { ':zero': 0 },
              },
            },
            { Delete: { TableName: this.tableName, Key: roleNameKey(nameKey(role.name)) } },
          ],
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) {
        throw new ConflictError('The role is still assigned; remove it from all users and groups first');
      }
      throw err;
    }
  }

  async countUsersWithRole(roleId: string, max: number): Promise<number> {
    const { Count } = await this.db.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': `ROLE#${roleId}`, ':prefix': 'ASSIGNED#USER#' },
        Select: 'COUNT',
        Limit: max,
      }),
    );
    return Count ?? 0;
  }

  // ---------- Groups ----------

  async createGroup(group: Group): Promise<void> {
    const key = nameKey(group.name);
    const { roleIds: _roles, ...rest } = group; // starts empty; roles are added via assignRoleToGroup
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            this.put({ ...groupKey(group.id), entity: 'GROUP', gsi1pk: 'GROUPS', gsi1sk: key, ...rest }),
            this.put({ ...groupNameKey(key), groupId: group.id }),
          ],
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) throw new ConflictError(`A group named "${group.name}" already exists`);
      throw err;
    }
  }

  async getGroup(id: string): Promise<Group | undefined> {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tableName, Key: groupKey(id) }));
    return Item ? toGroup(Item) : undefined;
  }

  async getGroups(ids: string[]): Promise<Group[]> {
    const items = await batchGetAll(this.db, this.tableName, [...new Set(ids)].map(groupKey));
    return items.map(toGroup);
  }

  async listGroups(limit?: number, cursor?: string): Promise<Page<Group>> {
    const page = await this.listByType('GROUPS', limit, cursor);
    return { items: page.items.map(toGroup), nextCursor: page.nextCursor };
  }

  async updateGroup(group: Group, previousName: string): Promise<void> {
    const key = nameKey(group.name);
    const update = {
      Update: {
        TableName: this.tableName,
        Key: groupKey(group.id),
        ConditionExpression: 'attribute_exists(pk)',
        UpdateExpression: 'SET #n = :n, description = :d, updatedAt = :u, gsi1sk = :k',
        ExpressionAttributeNames: { '#n': 'name' },
        ExpressionAttributeValues: { ':n': group.name, ':d': group.description, ':u': group.updatedAt, ':k': key },
      },
    };
    const renamed = key !== nameKey(previousName);
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: renamed
            ? [
                update,
                { Delete: { TableName: this.tableName, Key: groupNameKey(nameKey(previousName)) } },
                this.put({ ...groupNameKey(key), groupId: group.id }),
              ]
            : [update],
        }),
      );
    } catch (err) {
      const codes = cancellationCodes(err);
      if (failedAt(codes, 0)) throw new NotFoundError('Group', group.id);
      if (failedAt(codes, 2)) throw new ConflictError(`A group named "${group.name}" already exists`);
      throw err;
    }
  }

  async deleteGroup(group: Group): Promise<void> {
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: this.tableName,
                Key: groupKey(group.id),
                ConditionExpression:
                  '(attribute_not_exists(memberCount) OR memberCount = :zero) AND attribute_not_exists(roleIds)',
                ExpressionAttributeValues: { ':zero': 0 },
              },
            },
            { Delete: { TableName: this.tableName, Key: groupNameKey(nameKey(group.name)) } },
          ],
        }),
      );
    } catch (err) {
      if (isConditionalFailure(err)) {
        throw new ConflictError('Remove all members and roles from the group before deleting it');
      }
      throw err;
    }
  }

  async listMemberIds(groupId: string, limit?: number, cursor?: string): Promise<Page<string>> {
    const page = await queryPage(
      this.db,
      {
        TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': `GROUP#${groupId}`, ':prefix': 'MEMBER#' },
        ProjectionExpression: 'userId, pk, sk',
      },
      limit,
      cursor,
    );
    return { items: page.items.map((i) => i.userId as string), nextCursor: page.nextCursor };
  }

  // ---------- Assignments ----------

  assignRoleToUser(userId: string, roleId: string): Promise<boolean> {
    return this.link({
      record: { ...assignmentKey(roleId, 'USER', userId), userId },
      counter: { key: roleKey(roleId), attribute: 'assignmentCount', missing: () => new NotFoundError('Role', roleId) },
      set: { key: userKey(userId), attribute: 'roleIds', value: roleId, missing: () => new NotFoundError('User', userId) },
    });
  }

  unassignRoleFromUser(userId: string, roleId: string): Promise<boolean> {
    return this.unlink({
      record: assignmentKey(roleId, 'USER', userId),
      counter: { key: roleKey(roleId), attribute: 'assignmentCount' },
      set: { key: userKey(userId), attribute: 'roleIds', value: roleId },
    });
  }

  assignRoleToGroup(groupId: string, roleId: string): Promise<boolean> {
    return this.link({
      record: { ...assignmentKey(roleId, 'GROUP', groupId), groupId },
      counter: { key: roleKey(roleId), attribute: 'assignmentCount', missing: () => new NotFoundError('Role', roleId) },
      set: { key: groupKey(groupId), attribute: 'roleIds', value: roleId, missing: () => new NotFoundError('Group', groupId) },
    });
  }

  unassignRoleFromGroup(groupId: string, roleId: string): Promise<boolean> {
    return this.unlink({
      record: assignmentKey(roleId, 'GROUP', groupId),
      counter: { key: roleKey(roleId), attribute: 'assignmentCount' },
      set: { key: groupKey(groupId), attribute: 'roleIds', value: roleId },
    });
  }

  addMember(groupId: string, userId: string): Promise<boolean> {
    return this.link({
      record: { pk: `GROUP#${groupId}`, sk: `MEMBER#${userId}`, userId },
      counter: { key: groupKey(groupId), attribute: 'memberCount', missing: () => new NotFoundError('Group', groupId) },
      set: { key: userKey(userId), attribute: 'groupIds', value: groupId, missing: () => new NotFoundError('User', userId) },
    });
  }

  removeMember(groupId: string, userId: string): Promise<boolean> {
    return this.unlink({
      record: { pk: `GROUP#${groupId}`, sk: `MEMBER#${userId}` },
      counter: { key: groupKey(groupId), attribute: 'memberCount' },
      set: { key: userKey(userId), attribute: 'groupIds', value: groupId },
    });
  }

  // ---------- helpers ----------

  /**
   * One transaction: create the link record (fails if it exists = already linked), +1 on the owner's
   * counter (fails if the owner is missing) and add the id to the other side's string set.
   */
  private async link(spec: {
    record: Item;
    counter: { key: Item; attribute: string; missing: () => Error };
    set: { key: Item; attribute: string; value: string; missing: () => Error };
  }): Promise<boolean> {
    const now = new Date().toISOString();
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            this.put({ ...spec.record, createdAt: now }),
            {
              Update: {
                TableName: this.tableName,
                Key: spec.counter.key,
                ConditionExpression: 'attribute_exists(pk)',
                UpdateExpression: 'ADD #c :one',
                ExpressionAttributeNames: { '#c': spec.counter.attribute },
                ExpressionAttributeValues: { ':one': 1 },
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: spec.set.key,
                ConditionExpression: 'attribute_exists(pk)',
                UpdateExpression: 'ADD #s :v SET updatedAt = :now',
                ExpressionAttributeNames: { '#s': spec.set.attribute },
                ExpressionAttributeValues: { ':v': new Set([spec.set.value]), ':now': now },
              },
            },
          ],
        }),
      );
      return true;
    } catch (err) {
      const codes = cancellationCodes(err);
      if (failedAt(codes, 1)) throw spec.counter.missing();
      if (failedAt(codes, 2)) throw spec.set.missing();
      if (failedAt(codes, 0)) return false; // already linked
      throw err;
    }
  }

  private async unlink(spec: {
    record: Item;
    counter: { key: Item; attribute: string };
    set: { key: Item; attribute: string; value: string };
  }): Promise<boolean> {
    const now = new Date().toISOString();
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: this.tableName,
                Key: spec.record,
                ConditionExpression: 'attribute_exists(pk)',
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: spec.counter.key,
                ConditionExpression: 'attribute_exists(pk)',
                UpdateExpression: 'ADD #c :minus',
                ExpressionAttributeNames: { '#c': spec.counter.attribute },
                ExpressionAttributeValues: { ':minus': -1 },
              },
            },
            {
              Update: {
                TableName: this.tableName,
                Key: spec.set.key,
                ConditionExpression: 'attribute_exists(pk)',
                UpdateExpression: 'DELETE #s :v SET updatedAt = :now',
                ExpressionAttributeNames: { '#s': spec.set.attribute },
                ExpressionAttributeValues: { ':v': new Set([spec.set.value]), ':now': now },
              },
            },
          ],
        }),
      );
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false; // not linked (or already removed)
      throw err;
    }
  }

  private put(item: Item) {
    return {
      Put: { TableName: this.tableName, Item: item, ConditionExpression: 'attribute_not_exists(pk)' },
    };
  }

  private listByType(type: 'ROLES' | 'GROUPS', limit?: number, cursor?: string): Promise<Page<Item>> {
    return queryPage(
      this.db,
      {
        TableName: this.tableName,
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :p',
        ExpressionAttributeValues: { ':p': type },
      },
      limit,
      cursor,
    );
  }
}

const roleKey = (id: string) => ({ pk: `ROLE#${id}`, sk: 'ROLE' });
const roleNameKey = (key: string) => ({ pk: `ROLENAME#${key}`, sk: 'ROLENAME' });
const groupKey = (id: string) => ({ pk: `GROUP#${id}`, sk: 'GROUP' });
const groupNameKey = (key: string) => ({ pk: `GROUPNAME#${key}`, sk: 'GROUPNAME' });
const assignmentKey = (roleId: string, kind: 'USER' | 'GROUP', id: string) => ({
  pk: `ROLE#${roleId}`,
  sk: `ASSIGNED#${kind}#${id}`,
});

function toRole(item: Item): Role {
  const rest = stripKeys(item) as unknown as Role;
  return {
    ...rest,
    permissions: (rest.permissions ?? []).slice(),
    system: rest.system === true,
    assignmentCount: Number(rest.assignmentCount ?? 0),
  };
}

function toGroup(item: Item): Group {
  const rest = stripKeys(item) as unknown as Group;
  return { ...rest, roleIds: toStringArray(item.roleIds), memberCount: Number(rest.memberCount ?? 0) };
}
