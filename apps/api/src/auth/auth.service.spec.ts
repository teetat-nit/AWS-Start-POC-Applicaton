import { JwtTokenVerifier } from '@happy-path/platform';
import {
  AccountDisabledError,
  EmailAlreadyRegisteredError,
  ExternalIdentityRejectedError,
  InvalidCredentialsError,
  InvalidSessionError,
} from '../common/errors';
import { createIdentityTestbed } from '../test-support';
import { toPublicUser } from '../users/user.entity';

describe('AuthService', () => {
  const alice = { email: '  Alice@Example.com ', password: 'correct horse battery', name: 'Alice' };

  it('registers a user with a normalised email and never exposes the hash', async () => {
    const { auth } = await createIdentityTestbed();
    const user = toPublicUser(await auth.register(alice));
    expect(user.email).toBe('alice@example.com');
    expect(user.providers).toEqual(['local']);
    expect(user).not.toHaveProperty('passwordHash');
  });

  it('rejects a duplicate email regardless of case', async () => {
    const { auth } = await createIdentityTestbed();
    await auth.register(alice);
    await expect(auth.register({ ...alice, email: 'ALICE@example.com' })).rejects.toBeInstanceOf(
      EmailAlreadyRegisteredError,
    );
  });

  it('logs in with the right password and rejects a wrong one, an unknown email or a disabled account', async () => {
    const { auth, users } = await createIdentityTestbed();
    const user = await auth.register(alice);
    await expect(auth.login({ email: 'alice@example.com', password: alice.password })).resolves.toMatchObject({
      email: 'alice@example.com',
    });
    await expect(auth.login({ email: 'alice@example.com', password: 'nope' })).rejects.toBeInstanceOf(
      InvalidCredentialsError,
    );
    await expect(auth.login({ email: 'bob@example.com', password: 'whatever' })).rejects.toBeInstanceOf(
      InvalidCredentialsError,
    );
    await users.setStatus(user.id, 'disabled');
    await expect(auth.login({ email: 'alice@example.com', password: alice.password })).rejects.toBeInstanceOf(
      AccountDisabledError,
    );
  });

  it('issues an ES256 access token with the effective permissions, verifiable with the public key only', async () => {
    const { auth, signer, rbac } = await createIdentityTestbed();
    const user = await auth.register(alice);
    await rbac.assignRoleToUser(user.id, 'sales-rep');
    const session = await auth.startSession(await auth.login(alice));
    const verifier = JwtTokenVerifier.fromPublicKeyPem(() => signer.publicKeyPem());
    const principal = await verifier.verify(session.accessToken);
    expect(principal.userId).toBe(user.id);
    expect(principal.permissions).toContain('sales.orders.create');
    expect(principal.permissions).not.toContain('sales.orders.approve');
  });

  it('gives bootstrap administrators the admin role on first sign-in', async () => {
    const { auth } = await createIdentityTestbed({ BOOTSTRAP_ADMIN_EMAILS: 'alice@example.com' });
    const session = await auth.startSession(await auth.register(alice));
    expect(session.permissions).toEqual(['*']);
  });

  describe('refresh tokens', () => {
    it('rotates: a refresh token works once and returns a new one', async () => {
      const { auth } = await createIdentityTestbed();
      const first = await auth.startSession(await auth.register(alice));
      const second = await auth.refresh(first.refreshToken);
      expect(second.refreshToken).not.toBe(first.refreshToken);
      await expect(auth.refresh(second.refreshToken)).resolves.toBeDefined();
    });

    it('detects reuse of an old refresh token and revokes every session of the user', async () => {
      const { auth } = await createIdentityTestbed();
      const first = await auth.startSession(await auth.register(alice));
      const second = await auth.refresh(first.refreshToken);
      // An attacker replays the stolen first token...
      await expect(auth.refresh(first.refreshToken)).rejects.toBeInstanceOf(InvalidSessionError);
      // ...which also kills the legitimate, newer session.
      await expect(auth.refresh(second.refreshToken)).rejects.toBeInstanceOf(InvalidSessionError);
    });

    it('stops working when the user is disabled or signs out', async () => {
      const { auth, users } = await createIdentityTestbed();
      const user = await auth.register(alice);
      const a = await auth.startSession(user);
      const b = await auth.startSession(user);
      await auth.logout(a.refreshToken);
      await expect(auth.refresh(a.refreshToken)).rejects.toBeInstanceOf(InvalidSessionError);
      await users.setStatus(user.id, 'disabled');
      await expect(auth.refresh(b.refreshToken)).rejects.toBeInstanceOf(InvalidSessionError);
    });

    it('rejects a missing or unknown token', async () => {
      const { auth } = await createIdentityTestbed();
      await expect(auth.refresh(undefined)).rejects.toBeInstanceOf(InvalidSessionError);
      await expect(auth.refresh('not-a-real-token')).rejects.toBeInstanceOf(InvalidSessionError);
    });
  });

  describe('loginWithGoogle', () => {
    const google = { sub: 'g-123', email: 'alice@example.com', emailVerified: true, name: 'Alice G' };

    it('creates a new user on first Google sign-in and reuses it after', async () => {
      const { auth } = await createIdentityTestbed();
      const first = await auth.loginWithGoogle(google);
      const second = await auth.loginWithGoogle(google);
      expect(toPublicUser(first).providers).toEqual(['google']);
      expect(second.id).toBe(first.id);
    });

    it('links Google to an existing local account with the same verified email', async () => {
      const { auth } = await createIdentityTestbed();
      const local = await auth.register(alice);
      const linked = await auth.loginWithGoogle(google);
      expect(linked.id).toBe(local.id);
      expect(toPublicUser(linked).providers).toEqual(['local', 'google']);
    });

    it('refuses an unverified Google email', async () => {
      const { auth } = await createIdentityTestbed();
      await expect(auth.loginWithGoogle({ ...google, emailVerified: false })).rejects.toBeInstanceOf(
        ExternalIdentityRejectedError,
      );
    });
  });
});
