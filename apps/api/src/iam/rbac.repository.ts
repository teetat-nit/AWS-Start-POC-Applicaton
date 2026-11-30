import type { Page } from '@happy-path/platform';
import type { Group, Role } from './iam.entities';

/**
 * Storage port for roles, groups, memberships and role assignments.
 * Assignments keep three things consistent in one transaction: the assignment record, the counter on the
 * role/group (so deletes can refuse while still in use) and the roleIds/groupIds list on the user/group.
 * Assign/add methods return false when nothing changed (already assigned / already a member).
 */
export abstract class RbacRepository {
  // Roles
  /** Throws ConflictError when the id or name is taken. */
  abstract createRole(role: Role): Promise<void>;
  /** Creates or refreshes a built-in role from code, keeping its assignment count. */
  abstract upsertSystemRole(role: Omit<Role, 'assignmentCount' | 'createdAt' | 'updatedAt'>): Promise<void>;
  abstract getRole(id: string): Promise<Role | undefined>;
  abstract getRoles(ids: string[]): Promise<Role[]>;
  abstract listRoles(limit?: number, cursor?: string): Promise<Page<Role>>;
  /** Throws ConflictError when renaming to a taken name, NotFoundError when missing. */
  abstract updateRole(role: Role, previousName: string): Promise<void>;
  /** Throws ConflictError while the role is still assigned. */
  abstract deleteRole(role: Role): Promise<void>;
  /** Number of users the role is assigned to directly, counting at most `max`. */
  abstract countUsersWithRole(roleId: string, max: number): Promise<number>;

  // Groups
  abstract createGroup(group: Group): Promise<void>;
  abstract getGroup(id: string): Promise<Group | undefined>;
  abstract getGroups(ids: string[]): Promise<Group[]>;
  abstract listGroups(limit?: number, cursor?: string): Promise<Page<Group>>;
  abstract updateGroup(group: Group, previousName: string): Promise<void>;
  /** Throws ConflictError while the group still has members or roles. */
  abstract deleteGroup(group: Group): Promise<void>;
  abstract listMemberIds(groupId: string, limit?: number, cursor?: string): Promise<Page<string>>;

  // Assignments (all throw NotFoundError when the user, role or group does not exist)
  abstract assignRoleToUser(userId: string, roleId: string): Promise<boolean>;
  abstract unassignRoleFromUser(userId: string, roleId: string): Promise<boolean>;
  abstract assignRoleToGroup(groupId: string, roleId: string): Promise<boolean>;
  abstract unassignRoleFromGroup(groupId: string, roleId: string): Promise<boolean>;
  abstract addMember(groupId: string, userId: string): Promise<boolean>;
  abstract removeMember(groupId: string, userId: string): Promise<boolean>;
}
