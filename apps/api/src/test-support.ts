import type { Principal } from '@happy-path/platform';
import { SessionsRepository, InMemorySessionsRepository } from './auth/sessions.repository';
import { LocalTokenSigner } from './auth/token-signer';
import { AuthService } from './auth/auth.service';
import { loadAppConfig, type AppConfig } from './config/app-config';
import { InMemoryAuditRepository } from './iam/audit.repository';
import { IamService } from './iam/iam.service';
import { InMemoryRbacRepository } from './iam/in-memory-rbac.repository';
import { InMemoryIdentityDb } from './storage/in-memory-db';
import { newUser, type User } from './users/user.entity';
import { InMemoryUsersRepository } from './users/in-memory-users.repository';

/** Wires the identity services on the in-memory store, like the app does with DB_DRIVER=memory. */
export async function createIdentityTestbed(env: Record<string, string> = {}) {
  const config: AppConfig = loadAppConfig({ DB_DRIVER: 'memory', ...env });
  const db = new InMemoryIdentityDb();
  const users = new InMemoryUsersRepository(db);
  const rbac = new InMemoryRbacRepository(db);
  const audit = new InMemoryAuditRepository(db);
  const sessions: SessionsRepository = new InMemorySessionsRepository(db);
  const iam = new IamService(users, rbac, audit, config);
  await iam.onModuleInit();
  const signer = new LocalTokenSigner();
  const auth = new AuthService(users, sessions, iam, signer, config);

  let counter = 0;
  const createUser = async (overrides: Partial<User> = {}): Promise<User> => {
    counter += 1;
    const user = newUser({ id: `user-${counter}`, email: `user${counter}@example.com`, name: `User ${counter}`, ...overrides });
    await users.create(user);
    return user;
  };
  const principalFor = async (user: User): Promise<Principal> => {
    const fresh = (await users.findById(user.id))!;
    return { userId: fresh.id, email: fresh.email, name: fresh.name, permissions: await iam.effectivePermissions(fresh) };
  };

  return { config, db, users, rbac, audit, sessions, iam, signer, auth, createUser, principalFor };
}
