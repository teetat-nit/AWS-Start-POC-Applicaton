import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { trace } from '@opentelemetry/api';
import type { Request } from 'express';
import { hasPermission, type Permission } from '../permissions';
import { ACCESS_TOKEN_COOKIE, type Principal } from './principal';
import { TokenVerifier } from './token-verifier';

const IS_PUBLIC = 'auth:public';
const REQUIRED_PERMISSIONS = 'auth:permissions';

export type AuthenticatedRequest = Request & { principal?: Principal };

/** Skips authentication for a route or controller (sign-in, health checks, JWKS). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** The caller must hold ALL listed permissions. Class and method lists are combined. */
export const RequirePermissions = (...permissions: Permission[]) => SetMetadata(REQUIRED_PERMISSIONS, permissions);

/** The verified caller. Only use on routes that are not @Public(). */
export const CurrentPrincipal = createParamDecorator((_data: unknown, ctx: ExecutionContext): Principal => {
  const principal = ctx.switchToHttp().getRequest<AuthenticatedRequest>().principal;
  if (!principal) throw new UnauthorizedException();
  return principal;
});

/**
 * Global guard (register as APP_GUARD): deny by default. Every route needs a valid access token
 * (httpOnly cookie for the SPA, or "Authorization: Bearer" for API clients) unless marked @Public(),
 * plus every permission listed with @RequirePermissions(). 401 = not signed in, 403 = not allowed.
 */
@Injectable()
export class AccessTokenGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(TokenVerifier) private readonly verifier: TokenVerifier,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = extractAccessToken(req);
    if (!token) throw new UnauthorizedException('Sign in required');

    let principal: Principal;
    try {
      principal = await this.verifier.verify(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }
    req.principal = principal;
    trace.getActiveSpan()?.setAttribute('enduser.id', principal.userId);

    const required = this.reflector.getAllAndMerge<Permission[]>(REQUIRED_PERMISSIONS, targets) ?? [];
    const missing = required.filter((p) => !hasPermission(principal.permissions, p));
    if (missing.length > 0) {
      throw new ForbiddenException(`Missing permission: ${missing.join(', ')}`);
    }
    return true;
  }
}

export function extractAccessToken(req: Request): string | undefined {
  const cookies = req.cookies as Record<string, string | undefined> | undefined;
  const fromCookie = cookies?.[ACCESS_TOKEN_COOKIE];
  if (fromCookie) return fromCookie;
  const header = req.header('authorization');
  return header?.startsWith('Bearer ') ? header.slice(7).trim() || undefined : undefined;
}
