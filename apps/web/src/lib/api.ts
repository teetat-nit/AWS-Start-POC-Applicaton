/**
 * Typed client for the backend services. Same origin (/api/*) so the httpOnly session cookies are sent
 * automatically: /api/auth + /api/iam -> identity service, /api/sales -> sales service.
 *
 * Access tokens live ~15 minutes. When a call returns 401, the client asks the identity service for a new
 * one (POST /api/auth/refresh, which rotates the refresh cookie) and retries the call once.
 */

export interface User {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  providers: Array<'local' | 'google'>;
  status: 'active' | 'disabled';
  createdAt: string;
}

/** The signed-in user with effective permission patterns ("sales.orders.read", "sales.*", "*"). */
export interface Me extends User {
  permissions: string[];
  roleIds: string[];
  groupIds: string[];
}

export interface Session {
  user: User;
  permissions: string[];
}

export interface AuthProviders {
  local: boolean;
  google: boolean;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface RegisterInput extends LoginInput {
  name: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let refreshing: Promise<boolean> | undefined;

/** One refresh at a time, shared by every call that got a 401 meanwhile. */
function refreshSession(): Promise<boolean> {
  refreshing ??= fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' })
    .then((res) => res.ok)
    .catch(() => false)
    .finally(() => {
      refreshing = undefined;
    });
  return refreshing;
}

/** Sign-in endpoints report their own 401s (wrong password, expired session); everything else may refresh. */
const canRefresh = (path: string) => !path.startsWith('/auth/') || path === '/auth/me';

async function request<T>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
  const res = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    ...init,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...init.headers },
  });
  if (res.status === 401 && retry && canRefresh(path) && (await refreshSession())) {
    return request<T>(path, init, false);
  }
  if (res.status === 204) return undefined as T;

  const body: unknown = await res.json().catch(() => undefined);
  if (!res.ok) {
    const message = (body as { message?: string | string[] } | undefined)?.message;
    throw new ApiError(res.status, Array.isArray(message) ? message.join(', ') : (message ?? res.statusText));
  }
  return body as T;
}

const post = <T>(path: string, data?: unknown) =>
  request<T>(path, { method: 'POST', body: data === undefined ? undefined : JSON.stringify(data) });

export const api = {
  providers: () => request<AuthProviders>('/auth/providers'),
  me: () => request<Me>('/auth/me'),
  login: (input: LoginInput) => post<Session>('/auth/login', input),
  register: (input: RegisterInput) => post<Session>('/auth/register', input),
  logout: () => post<void>('/auth/logout'),
  /** Full-page navigation: the API redirects to Google, then back to the SPA with the cookies set. */
  googleLoginUrl: '/api/auth/google',
  get: <T>(path: string) => request<T>(path),
  post,
};

/** Same matching rules as the backend (see @happy-path/platform permissions). */
export function hasPermission(held: readonly string[], permission: string): boolean {
  return held.some(
    (p) => p === '*' || p === permission || (p.endsWith('.*') && permission.startsWith(p.slice(0, -1))),
  );
}
