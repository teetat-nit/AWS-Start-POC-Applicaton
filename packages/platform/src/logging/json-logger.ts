import type { LoggerService, LogLevel } from '@nestjs/common';
import { trace } from '@opentelemetry/api';

/**
 * One JSON object per line on stdout (the awslogs driver ships it to CloudWatch Logs).
 * Every line carries the active OpenTelemetry trace and span IDs, so CloudWatch and X-Ray can
 * jump from a log line to its trace and back. Never pass tokens, passwords or request bodies.
 */
export class JsonLogger implements LoggerService {
  constructor(private readonly service: string) {}

  log(message: unknown, ...params: unknown[]): void {
    this.write('info', message, params);
  }
  error(message: unknown, ...params: unknown[]): void {
    this.write('error', message, params);
  }
  warn(message: unknown, ...params: unknown[]): void {
    this.write('warn', message, params);
  }
  debug(message: unknown, ...params: unknown[]): void {
    this.write('debug', message, params);
  }
  verbose(message: unknown, ...params: unknown[]): void {
    this.write('verbose', message, params);
  }
  fatal(message: unknown, ...params: unknown[]): void {
    this.write('fatal', message, params);
  }

  private write(level: LogLevel | 'info', message: unknown, params: unknown[]): void {
    // Nest calls log(message, context) and error(message, stack, context).
    const rest = [...params];
    const context = typeof rest.at(-1) === 'string' ? (rest.pop() as string) : undefined;
    const stack = level === 'error' && typeof rest.at(-1) === 'string' ? (rest.pop() as string) : undefined;

    const entry: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      service: this.service,
      ...(context ? { context } : {}),
      ...toFields(message),
      ...(stack ? { stack } : {}),
      ...traceFields(),
    };
    process.stdout.write(`${JSON.stringify(entry)}\n`);
  }
}

function toFields(message: unknown): Record<string, unknown> {
  if (message instanceof Error) return { message: message.message, error: message.name, stack: message.stack };
  if (message && typeof message === 'object') return { ...(message as Record<string, unknown>) };
  return { message: String(message) };
}

/** trace_id/span_id (W3C) plus the X-Ray form "1-xxxxxxxx-xxxx…" used by CloudWatch trace-to-logs. */
export function traceFields(): Record<string, string> {
  const ctx = trace.getActiveSpan()?.spanContext();
  if (!ctx || !trace.isSpanContextValid(ctx)) return {};
  return {
    trace_id: ctx.traceId,
    span_id: ctx.spanId,
    'aws.xray.trace_id': `1-${ctx.traceId.slice(0, 8)}-${ctx.traceId.slice(8)}`,
  };
}
