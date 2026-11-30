import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  AccessDeniedError,
  ConflictError,
  InvalidRequestError,
  NotFoundError,
  PERMISSIONS,
  coversPattern,
  isValidPermissionPattern,
  normalizePatterns,
  type Page,
  type Principal,
} from '@happy-path/platform';
import { randomUUID } from 'node:crypto';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { toAdminUserView, type AdminUserView, type User, type UserStatus } from '../users/user.entity';
import { UsersRepository } from '../users/users.repository';
import { AuditRepository } from './audit.repository';
import { nameKey, type AuditAction, type AuditEntry, type Group, type Role } from './iam.entities';
import { RbacRepository } from './rbac.repository';
import { ADMIN_ROLE_ID, SYSTEM_ROLES } from './system-roles';

export interface RoleInput {
  name: string;
  description?: string;
  permissions: string[];
}

export interface GroupInput {
  name: string;
  description?: string;
}

export interface UserDetail extends AdminUserView {
  roles: Array<Pick<Role, 'id' | 'name'>>;
  groups: Array<Pick<Group, 'id' | 'name'>>;
  /** Effective permission patterns: direct roles + roles inherited from groups. */
  permissions: string[];
}

/** Actor used for changes the platform makes on its own (seeding, bootstrap admin, reuse detection). */
const SYSTEM_ACTOR = { userId: 'system', email: undefined };

/**
 * Role-based access control: users get permissions from roles, assigned directly or through groups.
 * Safety rules enforced here (not only in the UI):
 *  - nobody can grant a permission they do not hold (no privilege escalation)
 *  - system roles are defined in code and read-only through the API
 *  - you cannot disable yourself or remove the last administrator
 *  - every change is written to the audit log
 */
@Injectable()
export class IamService implements OnModuleInit {
  private readonly logger = new Logger(IamService.name);
  private readonly bootstrapAdmins: Set<string>;

  constructor(
    private readonly users: UsersRepository,
    private readonly rbac: RbacRepository,
    private readonly audit: AuditRepository,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.bootstrapAdmins = new Set(config.auth.bootstrapAdminEmails);
  }

  async onModuleInit(): Promise<void> {
    for (const role of SYSTEM_ROLES) {
      await this.rbac.upsertSystemRole({ ...role, system: true });
    }
    this.logger.log(`System roles ready: ${SYSTEM_ROLES.map((r) => r.id).join(', ')}`);
  }

  // ---------- Effective permissions ----------

  async effectivePermissions(user: User): Promise<string[]> {
    const groups = await this.rbac.getGroups(user.groupIds);
    const roleIds = new Set([...user.roleIds, ...groups.flatMap((g) => g.roleIds)]);
    const roles = await this.rbac.getRoles([...roleIds]);
    return normalizePatterns(roles.flatMap((r) => r.permissions));
  }

  /** First-time setup: emails in BOOTSTRAP_ADMIN_EMAILS get the admin role on sign-in. */
  async ensureBootstrapAdmin(user: User): Promise<User> {
    if (!this.bootstrapAdmins.has(user.email) || user.roleIds.includes(ADMIN_ROLE_ID)) return user;
    if (await this.rbac.assignRoleToUser(user.id, ADMIN_ROLE_ID)) {
      await this.record(SYSTEM_ACTOR, 'user.bootstrap_admin', 'user', user.id, { roleId: ADMIN_ROLE_ID });
      this.logger.warn({ msg: 'Granted admin role to bootstrap administrator', userId: user.id });
    }
    return (await this.users.findById(user.id)) ?? user;
  }

  listPermissions(): Array<{ name: string; description: string }> {
    return Object.entries(PERMISSIONS).map(([name, description]) => ({ name, description }));
  }

  // ---------- Users ----------

  async listUsers(limit?: number, cursor?: string): Promise<Page<AdminUserView>> {
    const page = await this.users.list(limit, cursor);
    return { items: page.items.map(toAdminUserView), nextCursor: page.nextCursor };
  }

  async getUser(id: string): Promise<UserDetail> {
    const user = await this.requireUser(id);
    const [roles, groups, permissions] = await Promise.all([
      this.rbac.getRoles(user.roleIds),
      this.rbac.getGroups(user.groupIds),
      this.effectivePermissions(user),
    ]);
    return {
      ...toAdminUserView(user),
      roles: roles.map(({ id: roleId, name }) => ({ id: roleId, name })),
      groups: groups.map(({ id: groupId, name }) => ({ id: groupId, name })),
      permissions,
    };
  }

  async setUserStatus(actor: Principal, id: string, status: UserStatus): Promise<AdminUserView> {
    if (actor.userId === id && status === 'disabled') {
      throw new InvalidRequestError('You cannot disable your own account');
    }
    const user = await this.users.setStatus(id, status);
    await this.record(actor, 'user.status_changed', 'user', id, { status });
    return toAdminUserView(user);
  }

  async revokeSessions(actor: Principal, id: string): Promise<void> {
    await this.requireUser(id);
    await this.users.bumpTokenVersion(id);
    await this.record(actor, 'user.sessions_revoked', 'user', id);
  }

  async assignRoleToUser(actor: Principal, userId: string, roleId: string): Promise<void> {
    const role = await this.requireRole(roleId);
    this.ensureCanGrant(actor, role.permissions);
    if (await this.rbac.assignRoleToUser(userId, roleId)) {
      await this.record(actor, 'role.assigned', 'user', userId, { roleId });
    }
  }

  async unassignRoleFromUser(actor: Principal, userId: string, roleId: string): Promise<void> {
    if (roleId === ADMIN_ROLE_ID) {
      if (actor.userId === userId) throw new InvalidRequestError('You cannot remove your own administrator role');
      if ((await this.rbac.countUsersWithRole(ADMIN_ROLE_ID, 2)) <= 1) {
        throw new ConflictError('Cannot remove the last administrator');
      }
    }
    if (await this.rbac.unassignRoleFromUser(userId, roleId)) {
      await this.record(actor, 'role.unassigned', 'user', userId, { roleId });
    }
  }

  // ---------- Roles ----------

  listRoles(limit?: number, cursor?: string): Promise<Page<Role>> {
    return this.rbac.listRoles(limit, cursor);
  }

  getRole(id: string): Promise<Role> {
    return this.requireRole(id);
  }

  async createRole(actor: Principal, input: RoleInput): Promise<Role> {
    const permissions = this.validatePatterns(input.permissions);
    this.ensureCanGrant(actor, permissions);
    this.ensureNotReservedName(input.name);
    const now = new Date().toISOString();
    const role: Role = {
      id: randomUUID(),
      name: input.name.trim(),
      description: input.description?.trim() ?? '',
      permissions,
      system: false,
      assignmentCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.rbac.createRole(role);
    await this.record(actor, 'role.created', 'role', role.id, { name: role.name, permissions });
    return role;
  }

  async updateRole(actor: Principal, id: string, input: Partial<RoleInput>): Promise<Role> {
    const current = await this.requireRole(id);
    if (current.system) throw new AccessDeniedError('System roles are managed in code and cannot be changed');
    const permissions = input.permissions ? this.validatePatterns(input.permissions) : current.permissions;
    // Editing a role changes the access of everyone who has it, so the same no-escalation rule applies.
    if (input.permissions) this.ensureCanGrant(actor, permissions);
    if (input.name !== undefined) this.ensureNotReservedName(input.name);
    const updated: Role = {
      ...current,
      name: input.name?.trim() ?? current.name,
      description: input.description?.trim() ?? current.description,
      permissions,
      updatedAt: new Date().toISOString(),
    };
    await this.rbac.updateRole(updated, current.name);
    await this.record(actor, 'role.updated', 'role', id, { name: updated.name, permissions });
    return updated;
  }

  async deleteRole(actor: Principal, id: string): Promise<void> {
    const role = await this.requireRole(id);
    if (role.system) throw new AccessDeniedError('System roles cannot be deleted');
    await this.rbac.deleteRole(role);
    await this.record(actor, 'role.deleted', 'role', id, { name: role.name });
  }

  // ---------- Groups ----------

  listGroups(limit?: number, cursor?: string): Promise<Page<Group>> {
    return this.rbac.listGroups(limit, cursor);
  }

  getGroup(id: string): Promise<Group> {
    return this.requireGroup(id);
  }

  async createGroup(actor: Principal, input: GroupInput): Promise<Group> {
    const now = new Date().toISOString();
    const group: Group = {
      id: randomUUID(),
      name: input.name.trim(),
      description: input.description?.trim() ?? '',
      roleIds: [],
      memberCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.rbac.createGroup(group);
    await this.record(actor, 'group.created', 'group', group.id, { name: group.name });
    return group;
  }

  async updateGroup(actor: Principal, id: string, input: Partial<GroupInput>): Promise<Group> {
    const current = await this.requireGroup(id);
    const updated: Group = {
      ...current,
      name: input.name?.trim() ?? current.name,
      description: input.description?.trim() ?? current.description,
      updatedAt: new Date().toISOString(),
    };
    await this.rbac.updateGroup(updated, current.name);
    await this.record(actor, 'group.updated', 'group', id, { name: updated.name });
    return updated;
  }

  async deleteGroup(actor: Principal, id: string): Promise<void> {
    const group = await this.requireGroup(id);
    await this.rbac.deleteGroup(group);
    await this.record(actor, 'group.deleted', 'group', id, { name: group.name });
  }

  async listMembers(groupId: string, limit?: number, cursor?: string): Promise<Page<AdminUserView>> {
    await this.requireGroup(groupId);
    const page = await this.rbac.listMemberIds(groupId, limit, cursor);
    const users = await Promise.all(page.items.map((id) => this.users.findById(id)));
    return {
      items: users.filter((u): u is User => u !== undefined).map(toAdminUserView),
      nextCursor: page.nextCursor,
    };
  }

  async addMember(actor: Principal, groupId: string, userId: string): Promise<void> {
    const group = await this.requireGroup(groupId);
    // Joining a group grants its roles, so the actor must hold all of them.
    const roles = await this.rbac.getRoles(group.roleIds);
    this.ensureCanGrant(actor, roles.flatMap((r) => r.permissions));
    if (await this.rbac.addMember(groupId, userId)) {
      await this.record(actor, 'group.member_added', 'group', groupId, { userId });
    }
  }

  async removeMember(actor: Principal, groupId: string, userId: string): Promise<void> {
    if (await this.rbac.removeMember(groupId, userId)) {
      await this.record(actor, 'group.member_removed', 'group', groupId, { userId });
    }
  }

  async assignRoleToGroup(actor: Principal, groupId: string, roleId: string): Promise<void> {
    const role = await this.requireRole(roleId);
    this.ensureCanGrant(actor, role.permissions);
    if (await this.rbac.assignRoleToGroup(groupId, roleId)) {
      await this.record(actor, 'role.assigned', 'group', groupId, { roleId });
    }
  }

  async unassignRoleFromGroup(actor: Principal, groupId: string, roleId: string): Promise<void> {
    if (await this.rbac.unassignRoleFromGroup(groupId, roleId)) {
      await this.record(actor, 'role.unassigned', 'group', groupId, { roleId });
    }
  }

  // ---------- Audit ----------

  listAudit(month: string | undefined, limit?: number, cursor?: string): Promise<Page<AuditEntry>> {
    return this.audit.list(month ?? new Date().toISOString().slice(0, 7), limit, cursor);
  }

  /** Called by AuthService when a used refresh token is presented again. */
  async recordSessionReuse(userId: string): Promise<void> {
    await this.record(SYSTEM_ACTOR, 'session.reuse_detected', 'session', userId);
  }

  // ---------- helpers ----------

  private ensureCanGrant(actor: Principal, patterns: string[]): void {
    const missing = [...new Set(patterns)].filter((p) => !coversPattern(actor.permissions, p));
    if (missing.length > 0) {
      throw new AccessDeniedError(`You cannot grant permissions you do not hold: ${missing.join(', ')}`);
    }
  }

  private validatePatterns(patterns: string[]): string[] {
    const invalid = patterns.filter((p) => !isValidPermissionPattern(p));
    if (invalid.length > 0) throw new InvalidRequestError(`Unknown permission(s): ${invalid.join(', ')}`);
    return normalizePatterns(patterns);
  }

  private ensureNotReservedName(name: string): void {
    const reserved = SYSTEM_ROLES.some((r) => nameKey(r.name) === nameKey(name) || r.id === nameKey(name));
    if (reserved) throw new ConflictError(`"${name.trim()}" is reserved for a system role`);
  }

  private async requireUser(id: string): Promise<User> {
    const user = await this.users.findById(id);
    if (!user) throw new NotFoundError('User', id);
    return user;
  }

  private async requireRole(id: string): Promise<Role> {
    const role = await this.rbac.getRole(id);
    if (!role) throw new NotFoundError('Role', id);
    return role;
  }

  private async requireGroup(id: string): Promise<Group> {
    const group = await this.rbac.getGroup(id);
    if (!group) throw new NotFoundError('Group', id);
    return group;
  }

  /** Audit writes must never undo a change that already happened, so failures are logged, not thrown. */
  private async record(
    actor: { userId: string; email?: string },
    action: AuditAction,
    targetType: AuditEntry['targetType'],
    targetId: string,
    details?: AuditEntry['details'],
  ): Promise<void> {
    const entry: AuditEntry = {
      id: randomUUID(),
      at: new Date().toISOString(),
      actorId: actor.userId,
      actorEmail: actor.email,
      action,
      targetType,
      targetId,
      details,
    };
    try {
      await this.audit.record(entry);
    } catch (err) {
      this.logger.error({ msg: 'Failed to write audit entry', action, targetId, error: String(err) });
    }
  }
}

