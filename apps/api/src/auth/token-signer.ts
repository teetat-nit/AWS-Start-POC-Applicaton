import { GetPublicKeyCommand, KMSClient, SignCommand } from '@aws-sdk/client-kms';
import {
  TOKEN_ALGORITHM,
  TOKEN_AUDIENCE,
  TOKEN_ISSUER,
  spkiDerToPem,
  type AccessTokenClaims,
} from '@happy-path/platform';
import { SignJWT, exportJWK, exportSPKI, generateKeyPair, importSPKI, type JWK } from 'jose';
import { createHash, randomUUID } from 'node:crypto';
import { derToJoseSignature } from './ecdsa';

/**
 * Signs access tokens (ES256). Other services verify them with the PUBLIC key only:
 * in AWS by reading it from KMS, locally from /api/auth/jwks.json.
 */
export abstract class TokenSigner {
  abstract sign(claims: AccessTokenClaims, ttlSeconds: number): Promise<string>;
  abstract publicKeyPem(): Promise<string>;
  abstract jwks(): Promise<{ keys: JWK[] }>;
}

/** Production: the private key never leaves AWS KMS (ECC_NIST_P256, SIGN_VERIFY). */
export class KmsTokenSigner extends TokenSigner {
  private readonly kms: KMSClient;
  private publicKey?: Promise<{ pem: string; kid: string; jwk: JWK }>;

  constructor(
    private readonly keyId: string,
    region: string,
  ) {
    super();
    this.kms = new KMSClient({ region });
  }

  async sign(claims: AccessTokenClaims, ttlSeconds: number): Promise<string> {
    const { kid } = await this.loadPublicKey();
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: TOKEN_ALGORITHM, typ: 'JWT', kid };
    const payload = {
      ...claims,
      iss: TOKEN_ISSUER,
      aud: TOKEN_AUDIENCE,
      iat: now,
      exp: now + ttlSeconds,
      jti: randomUUID(),
    };
    const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const { Signature } = await this.kms.send(
      new SignCommand({
        KeyId: this.keyId,
        Message: createHash('sha256').update(signingInput).digest(),
        MessageType: 'DIGEST',
        SigningAlgorithm: 'ECDSA_SHA_256',
      }),
    );
    if (!Signature) throw new Error('KMS returned no signature');
    return `${signingInput}.${derToJoseSignature(Signature).toString('base64url')}`;
  }

  async publicKeyPem(): Promise<string> {
    return (await this.loadPublicKey()).pem;
  }

  async jwks(): Promise<{ keys: JWK[] }> {
    return { keys: [(await this.loadPublicKey()).jwk] };
  }

  private loadPublicKey() {
    if (!this.publicKey) {
      this.publicKey = (async () => {
        const { PublicKey } = await this.kms.send(new GetPublicKeyCommand({ KeyId: this.keyId }));
        if (!PublicKey) throw new Error(`KMS key ${this.keyId} returned no public key`);
        const pem = spkiDerToPem(PublicKey);
        const kid = createHash('sha256').update(PublicKey).digest('base64url').slice(0, 16);
        const jwk = { ...(await exportJWK(await importSPKI(pem, TOKEN_ALGORITHM, { extractable: true }))), kid, alg: TOKEN_ALGORITHM, use: 'sig' };
        return { pem, kid, jwk };
      })();
      void this.publicKey.catch(() => {
        this.publicKey = undefined;
      });
    }
    return this.publicKey;
  }
}

/**
 * Local development only (refused in production by config validation): an in-memory key pair, created
 * at startup. Restarting the API invalidates existing sessions, which is fine for dev.
 */
export class LocalTokenSigner extends TokenSigner {
  private readonly keys = generateKeyPair(TOKEN_ALGORITHM, { extractable: true });
  private readonly kid = randomUUID().slice(0, 16);

  async sign(claims: AccessTokenClaims, ttlSeconds: number): Promise<string> {
    const { privateKey } = await this.keys;
    return new SignJWT({ ...claims })
      .setProtectedHeader({ alg: TOKEN_ALGORITHM, typ: 'JWT', kid: this.kid })
      .setIssuer(TOKEN_ISSUER)
      .setAudience(TOKEN_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${ttlSeconds}s`)
      .setJti(randomUUID())
      .sign(privateKey);
  }

  async publicKeyPem(): Promise<string> {
    return exportSPKI((await this.keys).publicKey);
  }

  async jwks(): Promise<{ keys: JWK[] }> {
    const jwk = await exportJWK((await this.keys).publicKey);
    return { keys: [{ ...jwk, kid: this.kid, alg: TOKEN_ALGORITHM, use: 'sig' }] };
  }
}

function b64url(value: string): string {
  return Buffer.from(value).toString('base64url');
}
