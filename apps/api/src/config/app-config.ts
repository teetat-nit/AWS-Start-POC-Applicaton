export const APP_CONFIG = Symbol('APP_CONFIG');

export type DbDriver = 'memory' | 'dynamodb';

export interface AppConfig {
  nodeEnv: string;
  isProduction: boolean;
  port: number;
  /** Origin the browser uses (Vite dev server locally, CloudFront/ALB URL in AWS). No trailing slash. */
  publicUrl: string;
  /** True when publicUrl is https: cookies get the Secure flag and helmet upgrades insecure requests. */
  httpsOnly: boolean;
  /** Directory with the built SPA to serve from the API (dev-only ALB hosting). Unset = API only. */
  webDir?: string;
  trustProxyHops: number;
  db: {
    driver: DbDriver;
    region: string;
    /** Single DynamoDB table holding users, roles, groups, sessions and the audit log. */
    tableName: string;
    /** Only set for DynamoDB Local. */
    endpoint?: string;
  };
  auth: {
    /** KMS asymmetric key (ECC_NIST_P256, SIGN_VERIFY) that signs access tokens. Required in production. */
    kmsKeyId?: string;
    accessTokenTtlSeconds: number;
    refreshTokenTtlSeconds: number;
    /** Users signing in with these emails get the "admin" role automatically (first-time setup). */
    bootstrapAdminEmails: string[];
  };
  google: {
    enabled: boolean;
    clientId: string;
    clientSecret: string;
    callbackUrl: string;
  };
}

/** Reads and validates configuration from environment variables. Fails fast on bad config. */
export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const errors: string[] = [];
  const nodeEnv = env.NODE_ENV ?? 'development';
  const isProduction = nodeEnv === 'production';

  const publicUrl = (env.APP_PUBLIC_URL ?? 'http://localhost:5173').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+$/.test(publicUrl)) {
    errors.push('APP_PUBLIC_URL must be an origin like https://app.example.com');
  }

  // Local dev works without Docker; AWS always sets DB_DRIVER=dynamodb.
  const driver = (env.DB_DRIVER ?? (isProduction ? 'dynamodb' : 'memory')) as DbDriver;
  if (driver !== 'memory' && driver !== 'dynamodb') {
    errors.push('DB_DRIVER must be "memory" or "dynamodb"');
  }
  if (isProduction && driver === 'memory') {
    errors.push('DB_DRIVER=memory is not allowed in production');
  }

  const tableName = env.IDENTITY_TABLE_NAME ?? '';
  if (driver === 'dynamodb' && !tableName) {
    errors.push('IDENTITY_TABLE_NAME is required when DB_DRIVER=dynamodb');
  }

  const kmsKeyId = env.AUTH_KMS_KEY_ID?.trim() || undefined;
  if (isProduction && !kmsKeyId) {
    errors.push('AUTH_KMS_KEY_ID is required in production (tokens must be signed by KMS)');
  }

  const accessTokenTtlSeconds = toInt(env.ACCESS_TOKEN_TTL_SECONDS, 900);
  const refreshTokenTtlSeconds = toInt(env.REFRESH_TOKEN_TTL_SECONDS, 7 * 24 * 3600);
  if (accessTokenTtlSeconds < 60 || accessTokenTtlSeconds > 3600) {
    errors.push('ACCESS_TOKEN_TTL_SECONDS must be between 60 and 3600');
  }
  if (refreshTokenTtlSeconds <= accessTokenTtlSeconds) {
    errors.push('REFRESH_TOKEN_TTL_SECONDS must be longer than ACCESS_TOKEN_TTL_SECONDS');
  }

  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim() ?? '';
  if (Boolean(clientId) !== Boolean(clientSecret)) {
    errors.push('Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither');
  }

  if (errors.length > 0) {
    throw new Error(`Invalid configuration:\n - ${errors.join('\n - ')}`);
  }

  return {
    nodeEnv,
    isProduction,
    port: toInt(env.PORT, 3000),
    publicUrl,
    httpsOnly: publicUrl.startsWith('https://'),
    webDir: env.SERVE_WEB_DIR?.trim() || undefined,
    trustProxyHops: toInt(env.TRUST_PROXY_HOPS, 1),
    db: {
      driver,
      region: env.AWS_REGION ?? 'ap-southeast-2',
      tableName,
      endpoint: env.DYNAMODB_ENDPOINT || undefined,
    },
    auth: {
      kmsKeyId,
      accessTokenTtlSeconds,
      refreshTokenTtlSeconds,
      bootstrapAdminEmails: (env.BOOTSTRAP_ADMIN_EMAILS ?? '')
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    },
    google: {
      enabled: Boolean(clientId && clientSecret),
      clientId,
      clientSecret,
      callbackUrl: `${publicUrl}/api/auth/google/callback`,
    },
  };
}

function toInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}
