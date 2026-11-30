import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { AuthenticatedRequest } from '../auth/access-token.guard';

const HEADER = 'x-correlation-id';
const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Adds a correlation ID to every request/response and writes one access-log line per request:
 * method, route, status, duration and the caller's user ID. No bodies, headers, cookies or tokens.
 */
@Injectable()
export class RequestLoggingMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.header(HEADER);
    const correlationId = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
    res.locals.correlationId = correlationId;
    res.setHeader(HEADER, correlationId);

    const started = process.hrtime.bigint();
    res.on('finish', () => {
      if (req.path.endsWith('/health')) return; // ALB health checks every 30 s: not worth logging
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const route = (req.route as { path?: string } | undefined)?.path;
      this.logger.log({
        msg: 'request',
        correlationId,
        method: req.method,
        route: route ?? req.path,
        status: res.statusCode,
        durationMs: Math.round(durationMs),
        userId: (req as AuthenticatedRequest).principal?.userId,
      });
    });
    next();
  }
}
