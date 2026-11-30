import { ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE } from '@happy-path/platform';
import type { CookieOptions, Request, Response } from 'express';
import type { AppConfig } from '../config/app-config';

/** The refresh token is only ever sent to /api/auth (refresh, logout), never to other services. */
const REFRESH_PATH = '/api/auth';

/** httpOnly so scripts cannot read the token; SameSite=Lax blocks cross-site POSTs. */
function accessCookie(config: AppConfig): CookieOptions {
  return {
    httpOnly: true,
    secure: config.httpsOnly,
    sameSite: 'lax',
    path: '/',
    maxAge: config.auth.accessTokenTtlSeconds * 1000,
  };
}

/** SameSite=Strict: browsers only send it on same-site requests made by the app itself. */
function refreshCookie(config: AppConfig): CookieOptions {
  return {
    httpOnly: true,
    secure: config.httpsOnly,
    sameSite: 'strict',
    path: REFRESH_PATH,
    maxAge: config.auth.refreshTokenTtlSeconds * 1000,
  };
}

export function setSessionCookies(
  res: Response,
  config: AppConfig,
  tokens: { accessToken: string; refreshToken: string },
): void {
  res.cookie(ACCESS_TOKEN_COOKIE, tokens.accessToken, accessCookie(config));
  res.cookie(REFRESH_TOKEN_COOKIE, tokens.refreshToken, refreshCookie(config));
}

export function clearSessionCookies(res: Response, config: AppConfig): void {
  const { maxAge: _a, ...access } = accessCookie(config);
  const { maxAge: _r, ...refresh } = refreshCookie(config);
  res.clearCookie(ACCESS_TOKEN_COOKIE, access);
  res.clearCookie(REFRESH_TOKEN_COOKIE, refresh);
}

export function readCookie(req: Request, name: string): string | undefined {
  const cookies = req.cookies as Record<string, string | undefined> | undefined;
  return cookies?.[name];
}
