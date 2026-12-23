/**
 * What this app attaches to Express requests, typed once. Import this module
 * (for its types) wherever these fields are read or set.
 */
import type { User } from './types';
import type { Session } from './sessions';

/** A web GUI cookie session, or a caller authenticated with an API token. */
export interface WebSession {
  username: string;
  createdAt: number;
  /** set until the user replaces the default / admin-reset password */
  mustChangePassword?: boolean;
  viaToken?: boolean;
  /** signed in through single sign-on */
  sso?: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** admin API caller, set by WebServer.requireAuth */
      session?: WebSession;
      /** file portal user and session, set by the portal's sign-in check */
      portalUser?: User;
      portalSession?: Session;
      /** small WebDAV request body (PROPFIND / PROPPATCH / LOCK), read before routing */
      davBody?: string;
    }
  }
}
