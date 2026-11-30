import { GetPublicKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { createRemoteJWKSet, importSPKI, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import {
  TOKEN_ALGORITHM,
  TOKEN_AUDIENCE,
  TOKEN_ISSUER,
  type Principal,
} from './principal';

type PublicKey = Awaited<ReturnType<typeof importSPKI>>;

type KeySource =
  | { kind: 'jwks'; getKey: JWTVerifyGetKey }
  | { kind: 'pem'; load: () => Promise<string> };

/** Verifies access tokens and returns the caller. Provided to the global AccessTokenGuard. */
export abstract class TokenVerifier {
  abstract verify(token: string): Promise<Principal>;
}

/**
 * ES256 JWT verification with only the PUBLIC key, so a service that verifies tokens can never mint them.
 *   - fromKms:     AWS (reads the public half of the KMS signing key once, then caches it)
 *   - fromJwksUrl: local development (the identity service publishes /api/auth/jwks.json)
 */
export class JwtTokenVerifier extends TokenVerifier {
  private fixedKey?: Promise<PublicKey>;

  private constructor(private readonly source: KeySource) {
    super();
  }

  static fromJwksUrl(url: string): JwtTokenVerifier {
    return new JwtTokenVerifier({
      kind: 'jwks',
      getKey: createRemoteJWKSet(new URL(url), { cacheMaxAge: 10 * 60_000, cooldownDuration: 30_000 }),
    });
  }

  static fromKms(keyId: string, region: string): JwtTokenVerifier {
    const kms = new KMSClient({ region });
    return new JwtTokenVerifier({
      kind: 'pem',
      load: async () => {
        const { PublicKey } = await kms.send(new GetPublicKeyCommand({ KeyId: keyId }));
        if (!PublicKey) throw new Error(`KMS key ${keyId} returned no public key`);
        return spkiDerToPem(PublicKey);
      },
    });
  }

  static fromPublicKeyPem(load: () => Promise<string>): JwtTokenVerifier {
    return new JwtTokenVerifier({ kind: 'pem', load });
  }

  async verify(token: string): Promise<Principal> {
    const options = {
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE,
      algorithms: [TOKEN_ALGORITHM],
      clockTolerance: 5,
    };
    const { payload } =
      this.source.kind === 'jwks'
        ? await jwtVerify(token, this.source.getKey, options)
        : await jwtVerify(token, await this.getFixedKey(this.source.load), options);
    return toPrincipal(payload);
  }

  private getFixedKey(load: () => Promise<string>): Promise<PublicKey> {
    if (!this.fixedKey) {
      this.fixedKey = load().then((pem) => importSPKI(pem, TOKEN_ALGORITHM));
      // A failed load (e.g. KMS throttled at startup) must not be cached forever.
      void this.fixedKey.catch(() => {
        this.fixedKey = undefined;
      });
    }
    return this.fixedKey;
  }
}

function toPrincipal(payload: JWTPayload): Principal {
  const { sub, email, name, perms } = payload as JWTPayload & Record<string, unknown>;
  if (
    typeof sub !== 'string' ||
    typeof email !== 'string' ||
    typeof name !== 'string' ||
    !Array.isArray(perms) ||
    !perms.every((p) => typeof p === 'string')
  ) {
    throw new Error('Access token is missing required claims');
  }
  return { userId: sub, email, name, permissions: perms };
}

/** DER SubjectPublicKeyInfo (what KMS GetPublicKey returns) to PEM. */
export function spkiDerToPem(der: Uint8Array): string {
  const base64 = Buffer.from(der).toString('base64').replace(/(.{64})/g, '$1\n');
  return `-----BEGIN PUBLIC KEY-----\n${base64}\n-----END PUBLIC KEY-----\n`;
}
