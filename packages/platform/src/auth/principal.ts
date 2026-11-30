/** The authenticated caller, taken from a verified access token. */
export interface Principal {
  userId: string;
  email: string;
  name: string;
  /** Permission patterns (see permissions.ts), resolved by the identity service at sign-in. */
  permissions: string[];
}

export const ACCESS_TOKEN_COOKIE = 'access_token';
export const REFRESH_TOKEN_COOKIE = 'refresh_token';

/** `iss` and `aud` claims. Verifiers reject tokens issued for anything else. */
export const TOKEN_ISSUER = 'happy-path-identity';
export const TOKEN_AUDIENCE = 'happy-path';
export const TOKEN_ALGORITHM = 'ES256';

/** Claims inside an access token. */
export interface AccessTokenClaims {
  sub: string;
  email: string;
  name: string;
  perms: string[];
}
