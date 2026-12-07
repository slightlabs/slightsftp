/**
 * Errors the admin service (admin-service.ts) throws, each with the HTTP
 * status the REST API answers with. The desktop app shows the message.
 * Any other error is a bad request (400) unless a route says otherwise.
 */
export class ServiceError extends Error {
  constructor(message: string, readonly status: number, readonly extra: Record<string, unknown> = {}) {
    super(message);
    this.name = new.target.name;
  }
}

export class BadRequestError extends ServiceError {
  constructor(message: string) { super(message, 400); }
}

export class NotFoundError extends ServiceError {
  constructor(message: string) { super(message, 404); }
}

export class ConflictError extends ServiceError {
  constructor(message: string) { super(message, 409); }
}

export class ForbiddenError extends ServiceError {
  constructor(message: string) { super(message, 403); }
}

export class UnavailableError extends ServiceError {
  constructor(message: string) { super(message, 503); }
}

/** A server we talk to (mail server, ACME CA) refused or failed. */
export class UpstreamError extends ServiceError {
  constructor(message: string, extra: Record<string, unknown> = {}) { super(message, 502, extra); }
}

export class GoneError extends ServiceError {
  constructor(message: string) { super(message, 410); }
}
