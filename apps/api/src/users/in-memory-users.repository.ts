import { NotFoundError, type Page } from '@happy-path/platform';
import { EmailAlreadyRegisteredError } from '../common/errors';
import { clone, paginate, type InMemoryIdentityDb } from '../storage/in-memory-db';
import type { User, UserStatus } from './user.entity';
import { UsersRepository } from './users.repository';

export class InMemoryUsersRepository extends UsersRepository {
  constructor(private readonly db: InMemoryIdentityDb) {
    super();
  }

  findById(id: string): Promise<User | undefined> {
    const user = this.db.users.get(id);
    return Promise.resolve(user ? clone(user) : undefined);
  }

  findByEmail(email: string): Promise<User | undefined> {
    return Promise.resolve(this.find((u) => u.email === email));
  }

  findByGoogleId(googleId: string): Promise<User | undefined> {
    return Promise.resolve(this.find((u) => u.googleId === googleId));
  }

  create(user: User): Promise<void> {
    const taken = [...this.db.users.values()].some(
      (u) => u.email === user.email || (user.googleId && u.googleId === user.googleId),
    );
    if (taken || this.db.users.has(user.id)) return Promise.reject(new EmailAlreadyRegisteredError());
    this.db.users.set(user.id, clone({ ...user, roleIds: [], groupIds: [] }));
    return Promise.resolve();
  }

  linkGoogle(userId: string, googleId: string, avatarUrl?: string): Promise<User> {
    const user = this.db.users.get(userId);
    if (!user) return Promise.reject(new NotFoundError('User', userId));
    if (this.find((u) => u.googleId === googleId)) return Promise.reject(new EmailAlreadyRegisteredError());
    user.googleId = googleId;
    user.avatarUrl ??= avatarUrl;
    user.updatedAt = new Date().toISOString();
    return Promise.resolve(clone(user));
  }

  list(limit?: number, cursor?: string): Promise<Page<User>> {
    return Promise.resolve(paginate([...this.db.users.values()], (u) => u.email, limit, cursor));
  }

  setStatus(id: string, status: UserStatus): Promise<User> {
    const user = this.db.users.get(id);
    if (!user) return Promise.reject(new NotFoundError('User', id));
    user.status = status;
    if (status === 'disabled') user.tokenVersion += 1;
    user.updatedAt = new Date().toISOString();
    return Promise.resolve(clone(user));
  }

  bumpTokenVersion(id: string): Promise<void> {
    const user = this.db.users.get(id);
    if (user) user.tokenVersion += 1;
    return Promise.resolve();
  }

  private find(predicate: (u: User) => boolean): User | undefined {
    const user = [...this.db.users.values()].find(predicate);
    return user ? clone(user) : undefined;
  }
}
