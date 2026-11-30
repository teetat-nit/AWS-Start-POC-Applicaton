import type { AuditEntry, Group, Role } from '../iam/iam.entities';
import type { Session } from '../auth/sessions.repository';
import type { User } from '../users/user.entity';

/**
 * Shared state for the in-memory repositories (local development without Docker, and unit tests).
 * Mirrors the DynamoDB design closely enough that services behave the same on both.
 */
export class InMemoryIdentityDb {
  readonly users = new Map<string, User>();
  readonly roles = new Map<string, Role>();
  readonly groups = new Map<string, Group>();
  /** groupId -> userIds */
  readonly members = new Map<string, Set<string>>();
  /** roleId -> "USER#id" | "GROUP#id" */
  readonly roleAssignments = new Map<string, Set<string>>();
  readonly sessions = new Map<string, Session>();
  readonly audit: AuditEntry[] = [];
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}


export { paginateInMemory as paginate } from '@happy-path/platform';
