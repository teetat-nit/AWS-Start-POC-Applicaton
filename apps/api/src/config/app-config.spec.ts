import { loadAppConfig } from './app-config';

describe('loadAppConfig', () => {
  const base = { DB_DRIVER: 'memory' };
  const production = {
    NODE_ENV: 'production',
    DB_DRIVER: 'dynamodb',
    IDENTITY_TABLE_NAME: 'identity',
    AUTH_KMS_KEY_ID: 'arn:aws:kms:ap-southeast-2:111111111111:key/abc',
  };

  it('disables Google login when credentials are not set', () => {
    expect(loadAppConfig(base).google.enabled).toBe(false);
  });

  it('builds the Google callback URL from the public URL', () => {
    const config = loadAppConfig({
      ...base,
      APP_PUBLIC_URL: 'https://app.example.com/',
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
    });
    expect(config.google.callbackUrl).toBe('https://app.example.com/api/auth/google/callback');
  });

  it('marks cookies Secure only for an https public URL (plain-HTTP dev hosting must still log in)', () => {
    expect(loadAppConfig({ ...base, APP_PUBLIC_URL: 'https://app.example.com' }).httpsOnly).toBe(true);
    expect(loadAppConfig({ ...base, APP_PUBLIC_URL: 'http://alb.example.com' }).httpsOnly).toBe(false);
  });

  it('serves the SPA only when SERVE_WEB_DIR is set', () => {
    expect(loadAppConfig(base).webDir).toBeUndefined();
    expect(loadAppConfig({ ...base, SERVE_WEB_DIR: '/srv/web' }).webDir).toBe('/srv/web');
  });

  it('uses short-lived access tokens and longer refresh tokens by default', () => {
    const { auth } = loadAppConfig(base);
    expect(auth.accessTokenTtlSeconds).toBe(900);
    expect(auth.refreshTokenTtlSeconds).toBe(7 * 24 * 3600);
    expect(() => loadAppConfig({ ...base, ACCESS_TOKEN_TTL_SECONDS: '86400' })).toThrow(/ACCESS_TOKEN_TTL_SECONDS/);
  });

  it('normalises bootstrap admin emails', () => {
    expect(loadAppConfig({ ...base, BOOTSTRAP_ADMIN_EMAILS: ' Alice@Example.com, ,bob@example.com' }).auth
      .bootstrapAdminEmails).toEqual(['alice@example.com', 'bob@example.com']);
  });

  it('fails fast in production without KMS signing, without a table, or with the memory store', () => {
    expect(() => loadAppConfig(production)).not.toThrow();
    expect(() => loadAppConfig({ ...production, AUTH_KMS_KEY_ID: '' })).toThrow(/AUTH_KMS_KEY_ID/);
    expect(() => loadAppConfig({ ...production, IDENTITY_TABLE_NAME: '' })).toThrow(/IDENTITY_TABLE_NAME/);
    expect(() => loadAppConfig({ ...production, DB_DRIVER: 'memory' })).toThrow(/DB_DRIVER=memory/);
  });
});
