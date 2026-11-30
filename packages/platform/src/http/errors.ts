import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus } from '@nestjs/common';
import type { Response } from 'express';

/**
 * Base class for errors raised by services (business rules). Each subclass declares its HTTP status,
 * and DomainExceptionFilter turns it into JSON. Services never throw Nest HTTP exceptions directly.
 */
export abstract class DomainError extends Error {
  abstract readonly httpStatus: HttpStatus;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class NotFoundError extends DomainError {
  readonly httpStatus = HttpStatus.NOT_FOUND;
  constructor(entity: string, id: string) {
    super(`${entity} ${id} was not found`);
  }
}

export class ConflictError extends DomainError {
  readonly httpStatus = HttpStatus.CONFLICT;
}

/** Optimistic locking: the caller's `version` is stale. Re-read and retry. */
export class VersionConflictError extends DomainError {
  readonly httpStatus = HttpStatus.CONFLICT;
  constructor(entity: string, id: string) {
    super(`${entity} ${id} was changed by someone else; reload it and try again`);
  }
}

export class AccessDeniedError extends DomainError {
  readonly httpStatus = HttpStatus.FORBIDDEN;
}

export class InvalidRequestError extends DomainError {
  readonly httpStatus = HttpStatus.BAD_REQUEST;
}

/** A state-machine rule was broken, e.g. editing an order that is no longer a draft. */
export class InvalidStateError extends DomainError {
  readonly httpStatus = HttpStatus.UNPROCESSABLE_ENTITY;
}

/** Maps DomainErrors to `{ statusCode, error, message }`. Never leaks stack traces. */
@Catch(DomainError)
export class DomainExceptionFilter implements ExceptionFilter {
  catch(error: DomainError, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    res.status(error.httpStatus).json({ statusCode: error.httpStatus, error: error.name, message: error.message });
  }
}
