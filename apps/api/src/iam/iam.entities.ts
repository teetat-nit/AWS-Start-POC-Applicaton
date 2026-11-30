export interface Role {
  /** UUID for custom roles; a stable slug ("admin", "sales-rep", ...) for system roles. */
  id: string;
  name: string;
  description: string;
  /** Permission patterns, see @happy-path/platform permissions. */
  permissions: string[];
  /** System roles are defined in code (system-roles.ts) and cannot be edited or deleted through the API. */
  system: boolean;
  /** Number of users and groups the role is assigned to. A role can only be deleted at 0. */
  assignmentCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface Group {
  id: string;
  name: string;
  description: string;
  /** Roles every member inherits. */
  roleIds: string[];
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

export type AuditAction =
  | 'user.status_changed'
  | 'user.sessions_revoked'
  | 'user.bootstrap_admin'
  | 'session.reuse_detected'
  | 'role.created'
  | 'role.updated'
  | 'role.deleted'
  | 'role.assigned'
  | 'role.unassigned'
  | 'group.created'
  | 'group.updated'
  | 'group.deleted'
  | 'group.member_added'
  | 'group.member_removed';

export interface AuditEntry {
  id: string;
  at: string;
  /** User ID of whoever made the change, or "system". */
  actorId: string;
  actorEmail?: string;
  action: AuditAction;
  targetType: 'user' | 'role' | 'group' | 'session';
  targetId: string;
  details?: Record<string, string | number | boolean | string[]>;
}

/** Name used for uniqueness checks: case- and whitespace-insensitive. */
export function nameKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}
