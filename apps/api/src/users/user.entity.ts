export type AuthProvider = 'local' | 'google';
export type UserStatus = 'active' | 'disabled';

export interface User {
  id: string;
  /** Lower-cased, trimmed. Unique across all users. */
  email: string;
  name: string;
  /** argon2id hash. Absent for users who only sign in with Google. */
  passwordHash?: string;
  /** Google account subject ("sub"). Unique across all users. */
  googleId?: string;
  avatarUrl?: string;
  status: UserStatus;
  /** Roles assigned directly to the user (role IDs). Managed by RbacRepository. */
  roleIds: string[];
  /** Groups the user belongs to (group IDs). Managed by RbacRepository. */
  groupIds: string[];
  /** Incremented to revoke every refresh token of the user (disable, "sign out everywhere", token reuse). */
  tokenVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** Safe shape returned to clients: no hashes or external IDs. */
export interface PublicUser {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  providers: AuthProvider[];
  status: UserStatus;
  createdAt: string;
}

/** What administrators see in the user list. */
export interface AdminUserView extends PublicUser {
  roleIds: string[];
  groupIds: string[];
  updatedAt: string;
}

export function newUser(fields: Pick<User, 'id' | 'email' | 'name'> & Partial<User>): User {
  const now = new Date().toISOString();
  return { status: 'active', roleIds: [], groupIds: [], tokenVersion: 0, createdAt: now, updatedAt: now, ...fields };
}

export function toPublicUser(user: User): PublicUser {
  const providers: AuthProvider[] = [];
  if (user.passwordHash) providers.push('local');
  if (user.googleId) providers.push('google');
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    providers,
    status: user.status,
    createdAt: user.createdAt,
  };
}

export function toAdminUserView(user: User): AdminUserView {
  return { ...toPublicUser(user), roleIds: user.roleIds, groupIds: user.groupIds, updatedAt: user.updatedAt };
}
