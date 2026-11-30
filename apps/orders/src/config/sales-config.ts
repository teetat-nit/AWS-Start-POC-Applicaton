export const SALES_CONFIG = Symbol('SALES_CONFIG');

export interface SalesConfig {
  nodeEnv: string;
  isProduction: boolean;
  port: number;
  publicUrl: string;
  trustProxyHops: number;
  db: {
    driver: 'memory' | 'dynamodb';
    region: string;
    tableName: string;
    endpoint?: string;
  };
  /** How this service verifies access tokens: KMS public key in AWS, the identity service's JWKS locally. */
  auth: { kmsKeyId?: string; jwksUrl: string };
  /** All prices and orders use one currency (ISO 4217). Amounts are integers in minor units (satang, cents). */
  currency: string;
  /** Tax rate in basis points (700 = 7 % VAT). */
  taxRateBps: number;
}

export function loadSalesConfig(env: NodeJS.ProcessEnv = process.env): SalesConfig {
  const errors: string[] = [];
  const nodeEnv = env.NODE_ENV ?? 'development';
  const isProduction = nodeEnv === 'production';

  // Local dev works without Docker or .env; AWS always sets DB_DRIVER=dynamodb.
  const driver = (env.DB_DRIVER ?? (isProduction ? 'dynamodb' : 'memory')) as SalesConfig['db']['driver'];
  if (driver !== 'memory' && driver !== 'dynamodb') errors.push('DB_DRIVER must be "memory" or "dynamodb"');
  if (isProduction && driver === 'memory') errors.push('DB_DRIVER=memory is not allowed in production');

  const tableName = env.ORDERS_TABLE_NAME ?? '';
  if (driver === 'dynamodb' && !tableName) errors.push('ORDERS_TABLE_NAME is required when DB_DRIVER=dynamodb');

  const kmsKeyId = env.AUTH_KMS_KEY_ID?.trim() || undefined;
  if (isProduction && !kmsKeyId) errors.push('AUTH_KMS_KEY_ID is required in production');

  const currency = (env.CURRENCY ?? 'THB').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) errors.push('CURRENCY must be a 3-letter ISO 4217 code');

  const taxRateBps = toInt(env.TAX_RATE_BPS, 700);
  if (taxRateBps < 0 || taxRateBps > 10_000) errors.push('TAX_RATE_BPS must be between 0 and 10000');

  if (errors.length > 0) throw new Error(`Invalid configuration:\n - ${errors.join('\n - ')}`);

  return {
    nodeEnv,
    isProduction,
    port: toInt(env.PORT, 3001),
    publicUrl: (env.APP_PUBLIC_URL ?? 'http://localhost:5173').replace(/\/+$/, ''),
    trustProxyHops: toInt(env.TRUST_PROXY_HOPS, 1),
    db: {
      driver,
      region: env.AWS_REGION ?? 'ap-southeast-2',
      tableName,
      endpoint: env.DYNAMODB_ENDPOINT || undefined,
    },
    auth: { kmsKeyId, jwksUrl: env.AUTH_JWKS_URL ?? 'http://localhost:3000/api/auth/jwks.json' },
    currency,
    taxRateBps,
  };
}

function toInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}
