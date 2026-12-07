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

/** The message of anything thrown (an Error's message, otherwise the value as text). */
export function errorMessage(err: unknown): string {
  const message = (err as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' && message ? message : String(err);
}

/** The `code` of a Node.js system error (ENOENT, EACCES, ...), if there is one. */
export function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Another field of anything thrown (`name`, `statusCode`, ...), if it has one. */
export function errorField(err: unknown, key: string): unknown {
  return err !== null && typeof err === 'object' ? (err as Record<string, unknown>)[key] : undefined;
}
