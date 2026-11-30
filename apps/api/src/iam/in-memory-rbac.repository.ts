import { ConflictError, NotFoundError, type Page } from '@happy-path/platform';
import { clone, paginate, type InMemoryIdentityDb } from '../storage/in-memory-db';
import { nameKey, type Group, type Role } from './iam.entities';
import { RbacRepository } from './rbac.repository';

export class InMemoryRbacRepository extends RbacRepository {
  constructor(private readonly db: InMemoryIdentityDb) {
    super();
  }

  createRole(role: Role): Promise<void> {
    if (this.db.roles.has(role.id) || this.roleNameTaken(role.name)) {
      return Promise.reject(new ConflictError(`A role named "${role.name}" already exists`));
    }
    this.db.roles.set(role.id, clone(role));
    return Promise.resolve();
  }

  upsertSystemRole(role: Omit<Role, 'assignmentCount' | 'createdAt' | 'updatedAt'>): Promise<void> {
    const now = new Date().toISOString();
    const existing = this.db.roles.get(role.id);
    this.db.roles.set(role.id, {
      ...role,
      assignmentCount: existing?.assignmentCount ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    return Promise.resolve();
  }

  getRole(id: string): Promise<Role | undefined> {
    const role = this.db.roles.get(id);
    return Promise.resolve(role ? clone(role) : undefined);
  }

  getRoles(ids: string[]): Promise<Role[]> {
    return Promise.resolve(ids.flatMap((id) => (this.db.roles.has(id) ? [clone(this.db.roles.get(id)!)] : [])));
  }

  listRoles(limit?: number, cursor?: string): Promise<Page<Role>> {
    return Promise.resolve(paginate([...this.db.roles.values()], (r) => nameKey(r.name), limit, cursor));
  }

  updateRole(role: Role, previousName: string): Promise<void> {
    if (!this.db.roles.has(role.id)) return Promise.reject(new NotFoundError('Role', role.id));
    if (nameKey(role.name) !== nameKey(previousName) && this.roleNameTaken(role.name)) {
      return Promise.reject(new ConflictError(`A role named "${role.name}" already exists`));
    }
    this.db.roles.set(role.id, clone(role));
    return Promise.resolve();
  }

  deleteRole(role: Role): Promise<void> {
    if ((this.db.roleAssignments.get(role.id)?.size ?? 0) > 0) {
      return Promise.reject(new ConflictError('The role is still assigned; remove it from all users and groups first'));
    }
    this.db.roles.delete(role.id);
    return Promise.resolve();
  }

  countUsersWithRole(roleId: string, max: number): Promise<number> {
    const users = [...(this.db.roleAssignments.get(roleId) ?? [])].filter((a) => a.startsWith('USER#'));
    return Promise.resolve(Math.min(users.length, max));
  }

  createGroup(group: Group): Promise<void> {
    if (this.db.groups.has(group.id) || this.groupNameTaken(group.name)) {
      return Promise.reject(new ConflictError(`A group named "${group.name}" already exists`));
    }
    this.db.groups.set(group.id, clone(group));
    return Promise.resolve();
  }

  getGroup(id: string): Promise<Group | undefined> {
    const group = this.db.groups.get(id);
    return Promise.resolve(group ? clone(group) : undefined);
  }

  getGroups(ids: string[]): Promise<Group[]> {
    return Promise.resolve(ids.flatMap((id) => (this.db.groups.has(id) ? [clone(this.db.groups.get(id)!)] : [])));
  }

  listGroups(limit?: number, cursor?: string): Promise<Page<Group>> {
    return Promise.resolve(paginate([...this.db.groups.values()], (g) => nameKey(g.name), limit, cursor));
  }

  updateGroup(group: Group, previousName: string): Promise<void> {
    if (!this.db.groups.has(group.id)) return Promise.reject(new NotFoundError('Group', group.id));
    if (nameKey(group.name) !== nameKey(previousName) && this.groupNameTaken(group.name)) {
      return Promise.reject(new ConflictError(`A group named "${group.name}" already exists`));
    }
    this.db.groups.set(group.id, clone(group));
    return Promise.resolve();
  }

  deleteGroup(group: Group): Promise<void> {
    const current = this.db.groups.get(group.id);
    if (current && (current.memberCount > 0 || current.roleIds.length > 0)) {
      return Promise.reject(new ConflictError('Remove all members and roles from the group before deleting it'));
    }
    this.db.groups.delete(group.id);
    this.db.members.delete(group.id);
    return Promise.resolve();
  }

  listMemberIds(groupId: string, limit?: number, cursor?: string): Promise<Page<string>> {
    const ids = [...(this.db.members.get(groupId) ?? [])];
    return Promise.resolve(paginate(ids, (id) => id, limit, cursor));
  }

  assignRoleToUser(userId: string, roleId: string): Promise<boolean> {
    const user = this.db.users.get(userId);
    const role = this.db.roles.get(roleId);
    if (!role) return Promise.reject(new NotFoundError('Role', roleId));
    if (!user) return Promise.reject(new NotFoundError('User', userId));
    if (!this.addAssignment(roleId, `USER#${userId}`)) return Promise.resolve(false);
    role.assignmentCount += 1;
    user.roleIds = [...new Set([...user.roleIds, roleId])].sort();
    return Promise.resolve(true);
  }

  unassignRoleFromUser(userId: string, roleId: string): Promise<boolean> {
    if (!this.removeAssignment(roleId, `USER#${userId}`)) return Promise.resolve(false);
    const role = this.db.roles.get(roleId);
    if (role) role.assignmentCount -= 1;
    const user = this.db.users.get(userId);
    if (user) user.roleIds = user.roleIds.filter((id) => id !== roleId);
    return Promise.resolve(true);
  }

  assignRoleToGroup(groupId: string, roleId: string): Promise<boolean> {
    const group = this.db.groups.get(groupId);
    const role = this.db.roles.get(roleId);
    if (!role) return Promise.reject(new NotFoundError('Role', roleId));
    if (!group) return Promise.reject(new NotFoundError('Group', groupId));
    if (!this.addAssignment(roleId, `GROUP#${groupId}`)) return Promise.resolve(false);
    role.assignmentCount += 1;
    group.roleIds = [...new Set([...group.roleIds, roleId])].sort();
    return Promise.resolve(true);
  }

  unassignRoleFromGroup(groupId: string, roleId: string): Promise<boolean> {
    if (!this.removeAssignment(roleId, `GROUP#${groupId}`)) return Promise.resolve(false);
    const role = this.db.roles.get(roleId);
    if (role) role.assignmentCount -= 1;
    const group = this.db.groups.get(groupId);
    if (group) group.roleIds = group.roleIds.filter((id) => id !== roleId);
    return Promise.resolve(true);
  }

  addMember(groupId: string, userId: string): Promise<boolean> {
    const group = this.db.groups.get(groupId);
    const user = this.db.users.get(userId);
    if (!group) return Promise.reject(new NotFoundError('Group', groupId));
    if (!user) return Promise.reject(new NotFoundError('User', userId));
    const members = this.db.members.get(groupId) ?? new Set<string>();
    if (members.has(userId)) return Promise.resolve(false);
    members.add(userId);
    this.db.members.set(groupId, members);
    group.memberCount += 1;
    user.groupIds = [...new Set([...user.groupIds, groupId])].sort();
    return Promise.resolve(true);
  }

  removeMember(groupId: string, userId: string): Promise<boolean> {
    const members = this.db.members.get(groupId);
    if (!members?.delete(userId)) return Promise.resolve(false);
    const group = this.db.groups.get(groupId);
    if (group) group.memberCount -= 1;
    const user = this.db.users.get(userId);
    if (user) user.groupIds = user.groupIds.filter((id) => id !== groupId);
    return Promise.resolve(true);
  }

  private addAssignment(roleId: string, assignee: string): boolean {
    const set = this.db.roleAssignments.get(roleId) ?? new Set<string>();
    if (set.has(assignee)) return false;
    set.add(assignee);
    this.db.roleAssignments.set(roleId, set);
    return true;
  }

  private removeAssignment(roleId: string, assignee: string): boolean {
    return this.db.roleAssignments.get(roleId)?.delete(assignee) ?? false;
  }

  private roleNameTaken(name: string): boolean {
    return [...this.db.roles.values()].some((r) => nameKey(r.name) === nameKey(name));
  }

  private groupNameTaken(name: string): boolean {
    return [...this.db.groups.values()].some((g) => nameKey(g.name) === nameKey(name));
  }
}
