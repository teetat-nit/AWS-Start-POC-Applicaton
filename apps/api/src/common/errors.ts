import { HttpStatus } from '@nestjs/common';
import { DomainError } from '@happy-path/platform';

/**
 * Identity-specific domain errors. Generic ones (NotFoundError, ConflictError, AccessDeniedError, ...)
 * come from @happy-path/platform. All are mapped to HTTP by the platform's DomainExceptionFilter.
 */
export class EmailAlreadyRegisteredError extends DomainError {
  readonly httpStatus = HttpStatus.CONFLICT;
  constructor() {
    super('An account with this email already exists');
  }
}

export class InvalidCredentialsError extends DomainError {
  readonly httpStatus = HttpStatus.UNAUTHORIZED;
  constructor() {
    super('Invalid email or password');
  }
}

export class ExternalIdentityRejectedError extends DomainError {
  readonly httpStatus = HttpStatus.FORBIDDEN;
}

export class AccountDisabledError extends DomainError {
  readonly httpStatus = HttpStatus.FORBIDDEN;
  constructor() {
    super('This account is disabled. Contact an administrator.');
  }
}

/** Missing, expired, revoked or re-used refresh token. The client must sign in again. */
export class InvalidSessionError extends DomainError {
  readonly httpStatus = HttpStatus.UNAUTHORIZED;
  constructor() {
    super('Session expired. Please sign in again.');
  }
}
