import { SignJWT, exportSPKI, generateKeyPair } from 'jose';
import { TOKEN_AUDIENCE, TOKEN_ISSUER } from './principal';
import { JwtTokenVerifier, spkiDerToPem } from './token-verifier';

describe('JwtTokenVerifier', () => {
  const claims = { email: 'alice@example.com', name: 'Alice', perms: ['sales.orders.read'] };

  async function setup() {
    const { privateKey, publicKey } = await generateKeyPair('ES256');
    const pem = await exportSPKI(publicKey);
    const verifier = JwtTokenVerifier.fromPublicKeyPem(() => Promise.resolve(pem));
    const sign = (overrides: { iss?: string; aud?: string; exp?: string; alg?: string } = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: overrides.alg ?? 'ES256' })
        .setSubject('user-1')
        .setIssuer(overrides.iss ?? TOKEN_ISSUER)
        .setAudience(overrides.aud ?? TOKEN_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(overrides.exp ?? '5m')
        .sign(privateKey);
    return { verifier, sign, pem };
  }

  it('returns the principal from a valid token', async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign())).resolves.toEqual({
      userId: 'user-1',
      email: 'alice@example.com',
      name: 'Alice',
      permissions: ['sales.orders.read'],
    });
  });

  it('rejects a wrong issuer, a wrong audience and an expired token', async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign({ iss: 'someone-else' }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ aud: 'other-app' }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ exp: '-1m' }))).rejects.toThrow();
  });

  it('rejects a token signed by a different key', async () => {
    const { verifier } = await setup();
    const other = await setup();
    await expect(verifier.verify(await other.sign())).rejects.toThrow();
  });

  it('converts a DER public key to the same PEM jose exports', async () => {
    const { pem } = await setup();
    const der = Buffer.from(pem.replace(/-----[A-Z ]+-----|\s/g, ''), 'base64');
    expect(spkiDerToPem(der).replace(/\s/g, '')).toBe(pem.replace(/\s/g, ''));
  });
});
