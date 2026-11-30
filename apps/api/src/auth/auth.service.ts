import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Principal } from '@happy-path/platform';
import * as argon2 from 'argon2';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AccountDisabledError,
  EmailAlreadyRegisteredError,
  ExternalIdentityRejectedError,
  InvalidCredentialsError,
  InvalidSessionError,
} from '../common/errors';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { IamService } from '../iam/iam.service';
import { newUser, toPublicUser, type PublicUser, type User } from '../users/user.entity';
import { UsersRepository } from '../users/users.repository';
import type { LoginDto, RegisterDto } from './dto/auth.dto';
import { SessionsRepository } from './sessions.repository';
import { TokenSigner } from './token-signer';

export interface GoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  avatarUrl?: string;
}

export interface IssuedSession {
  user: PublicUser;
  permissions: string[];
  accessToken: string;
  refreshToken: string;
}

export interface Me extends PublicUser {
  permissions: string[];
  roleIds: string[];
  groupIds: string[];
}

// OWASP-recommended argon2id parameters (19 MiB, 2 iterations).
const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

/**
 * Sign-in and sessions. A session is:
 *  - an access token (ES256 JWT, ~15 min) with the user's permissions, verified by every service on its own
 *  - a refresh token (random, 7 days), stored hashed and rotated on every use; re-using an old one
 *    revokes all of the user's sessions (stolen-token detection)
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  /** Hash used to keep login timing the same whether or not the email exists. */
  private dummyHash?: Promise<string>;

  constructor(
    private readonly users: UsersRepository,
    private readonly sessions: SessionsRepository,
    private readonly iam: IamService,
    @Inject(TokenSigner) private readonly signer: TokenSigner,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async register(dto: RegisterDto): Promise<User> {
    const user = newUser({
      id: randomUUID(),
      email: normalizeEmail(dto.email),
      name: dto.name.trim(),
      passwordHash: await argon2.hash(dto.password, ARGON2_OPTIONS),
    });
    await this.users.create(user);
    return user;
  }

  async login(dto: LoginDto): Promise<User> {
    const user = await this.users.findByEmail(normalizeEmail(dto.email));
    if (!user?.passwordHash) {
      await argon2.verify(await this.getDummyHash(), dto.password);
      throw new InvalidCredentialsError();
    }
    if (!(await argon2.verify(user.passwordHash, dto.password))) {
      throw new InvalidCredentialsError();
    }
    if (user.status !== 'active') throw new AccountDisabledError();
    return user;
  }

  /** Finds or creates the user for a Google sign-in, linking by verified email. */
  async loginWithGoogle(identity: GoogleIdentity): Promise<User> {
    const user = await this.findOrCreateGoogleUser(identity);
    if (user.status !== 'active') throw new AccountDisabledError();
    return user;
  }

  /** Creates a new session (access + refresh token) for a signed-in user. */
  async startSession(signedIn: User): Promise<IssuedSession> {
    const user = await this.iam.ensureBootstrapAdmin(signedIn);
    const permissions = await this.iam.effectivePermissions(user);
    const accessToken = await this.signer.sign(
      { sub: user.id, email: user.email, name: user.name, perms: permissions },
      this.config.auth.accessTokenTtlSeconds,
    );

    const refreshToken = randomBytes(32).toString('base64url');
    const now = Date.now();
    await this.sessions.create({
      tokenHash: hashToken(refreshToken),
      userId: user.id,
      tokenVersion: user.tokenVersion,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.config.auth.refreshTokenTtlSeconds * 1000).toISOString(),
    });
    return { user: toPublicUser(user), permissions, accessToken, refreshToken };
  }

  /**
   * Exchanges a refresh token for a new session (rotation). The new access token carries fresh
   * permissions, so role changes apply within one access-token lifetime.
   */
  async refresh(refreshToken: string | undefined): Promise<IssuedSession> {
    if (!refreshToken) throw new InvalidSessionError();
    const tokenHash = hashToken(refreshToken);
    const session = await this.sessions.find(tokenHash);
    if (!session || Date.parse(session.expiresAt) <= Date.now()) throw new InvalidSessionError();

    if (session.usedAt || !(await this.sessions.markUsed(tokenHash, new Date().toISOString()))) {
      // The token was already exchanged once: someone else has a copy. Sign the user out everywhere.
      await this.users.bumpTokenVersion(session.userId);
      await this.iam.recordSessionReuse(session.userId);
      this.logger.warn({ msg: 'Refresh token reuse detected; all sessions revoked', userId: session.userId });
      throw new InvalidSessionError();
    }

    const user = await this.users.findById(session.userId);
    if (!user || user.status !== 'active' || user.tokenVersion !== session.tokenVersion) {
      throw new InvalidSessionError();
    }
    return this.startSession(user);
  }

  async logout(refreshToken: string | undefined): Promise<void> {
    if (refreshToken) await this.sessions.delete(hashToken(refreshToken));
  }

  /** Current user with permissions read fresh from the database (not from the token). */
  async me(principal: Principal): Promise<Me> {
    const user = await this.users.findById(principal.userId);
    if (!user || user.status !== 'active') throw new InvalidSessionError();
    return {
      ...toPublicUser(user),
      permissions: await this.iam.effectivePermissions(user),
      roleIds: user.roleIds,
      groupIds: user.groupIds,
    };
  }

  private async findOrCreateGoogleUser(identity: GoogleIdentity): Promise<User> {
    const existing = await this.users.findByGoogleId(identity.sub);
    if (existing) return existing;

    if (!identity.emailVerified) {
      throw new ExternalIdentityRejectedError('Google account email is not verified');
    }

    const email = normalizeEmail(identity.email);
    const byEmail = await this.users.findByEmail(email);
    if (byEmail) return this.users.linkGoogle(byEmail.id, identity.sub, identity.avatarUrl);

    const user = newUser({
      id: randomUUID(),
      email,
      name: identity.name.trim() || email,
      googleId: identity.sub,
      avatarUrl: identity.avatarUrl,
    });
    try {
      await this.users.create(user);
    } catch (err) {
      // Lost a race with a concurrent first sign-in for the same account: return the winner.
      if (err instanceof EmailAlreadyRegisteredError) {
        const winner = await this.users.findByGoogleId(identity.sub);
        if (winner) return winner;
      }
      throw err;
    }
    return user;
  }

  private getDummyHash(): Promise<string> {
    this.dummyHash ??= argon2.hash(randomUUID(), ARGON2_OPTIONS);
    return this.dummyHash;
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}
