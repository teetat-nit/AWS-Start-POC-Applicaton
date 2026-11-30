import type { Page } from '@happy-path/platform';
import type { User, UserStatus } from './user.entity';

/**
 * Storage port for users. Implementations: DynamoDbUsersRepository (AWS / DynamoDB Local)
 * and InMemoryUsersRepository (local dev without Docker, unit tests).
 * Role and group membership on the user (roleIds, groupIds) is written by RbacRepository.
 */
export abstract class UsersRepository {
  abstract findById(id: string): Promise<User | undefined>;
  abstract findByEmail(email: string): Promise<User | undefined>;
  abstract findByGoogleId(googleId: string): Promise<User | undefined>;
  /** Throws EmailAlreadyRegisteredError if the email (or Google ID) is taken. */
  abstract create(user: User): Promise<void>;
  /** Links a Google account to an existing user. */
  abstract linkGoogle(userId: string, googleId: string, avatarUrl?: string): Promise<User>;
  /** Users ordered by email. */
  abstract list(limit?: number, cursor?: string): Promise<Page<User>>;
  /** Disabling also increments tokenVersion, which revokes all of the user's refresh tokens. */
  abstract setStatus(id: string, status: UserStatus): Promise<User>;
  /** Revokes every refresh token of the user ("sign out everywhere"). */
  abstract bumpTokenVersion(id: string): Promise<void>;
}
