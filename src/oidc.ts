/**
 * Single sign-on with OpenID Connect (Microsoft Entra ID, Google Workspace,
 * Okta, Keycloak, Authentik, ...) for the web GUI and the file portal.
 *
 * Authorization code flow with PKCE. The ID token's signature is checked
 * against the provider's published keys (JWKS), and its issuer, audience,
 * expiry and nonce are checked. The signed-in identity (a claim such as
 * preferred_username or email) is matched to an existing SLightSFTP user, which
 * must have GUI access (web GUI) or web file access (portal): accounts are
 * never created by a sign-in. Multi-factor authentication is the provider's job,
 * so SLightSFTP's own two-factor code is not asked for after an OIDC sign-in.
 *
 * The desktop app's own sign-in window keeps using passwords.
 */
import * as crypto from 'crypto';
import express, { Request, Response } from 'express';
import { DatabaseManager } from './database';
import { User } from './types';
import { getLoginGuard, TOO_MANY_ATTEMPTS, userIpAllowed } from './login-guard';
import { accountProblemMessage, signInRefusal } from './account-status';
import logger from './logger';
import { errorMessage, errorField } from './service-errors';

export const OIDC_SETTING = 'oidc';
export const OIDC_SECRET_SETTING = 'oidcClientSecret';
export const CALLBACK_PATH = '/auth/oidc/callback';
const STATE_COOKIE = 'oidcState';
const MAX_SPENT_STATES = 10_000;
const PENDING_TTL_MS = 10 * 60_000;
const CLOCK_SKEW_S = 120;

export type OidcTarget = 'gui' | 'portal';

export interface OidcSettings {
  enabled: boolean;
  /** e.g. https://login.microsoftonline.com/<tenant id>/v2.0 or https://accounts.google.com */
  issuer: string;
  clientId: string;
  scopes: string;
  /** the ID token claim holding the SLightSFTP username */
  usernameClaim: string;
  /** "alice@contoso.com" signs in as "alice" (only for a domain in `domains`) */
  stripDomain: boolean;
  /**
   * Domains whose addresses stripDomain may shorten, e.g. ["contoso.com"]. Without
   * this list "alice@gmail.com" would sign in as alice wherever the provider has
   * one issuer for every account (Google, multi-tenant Entra apps).
   */
  domains: string[];
  /** allow it for the web GUI / the file portal */
  gui: boolean;
  portal: boolean;
  buttonLabel: string;
  /** public address of the web server (behind a proxy); empty: the address the browser used */
  publicUrl: string;
}

export const OIDC_DEFAULTS: OidcSettings = {
  enabled: false, issuer: '', clientId: '', scopes: 'openid email profile', usernameClaim: 'preferred_username',
  stripDomain: false, domains: [], gui: true, portal: true, buttonLabel: 'Sign in with single sign-on', publicUrl: '',
};

// ── settings ────────────────────────────────────────────────────────────
export function readOidcSettings(db: DatabaseManager): OidcSettings {
  try {
    const raw = db.getSetting(OIDC_SETTING);
    return raw ? { ...OIDC_DEFAULTS, ...JSON.parse(raw) } : { ...OIDC_DEFAULTS };
  } catch {
    return { ...OIDC_DEFAULTS };
  }
}

export function publicOidcSettings(db: DatabaseManager): OidcSettings & { hasClientSecret: boolean } {
  return { ...readOidcSettings(db), hasClientSecret: !!db.getSetting(OIDC_SECRET_SETTING) };
}

const httpsUrl = (value: string, what: string, allowHttpLocal = false): string => {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${what} must be a URL`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(allowHttpLocal && local && url.protocol === 'http:')) throw new Error(`${what} must use https://`);
  return value.replace(/\/+$/, '');
};

/** Validate and store; `clientSecret` replaces the saved one ("" removes it, omitted keeps it). */
export function saveOidcSettings(db: DatabaseManager, input: Partial<OidcSettings> & { clientSecret?: string }): OidcSettings & { hasClientSecret: boolean } {
  const next: OidcSettings = { ...readOidcSettings(db) };
  const text = (v: unknown, max = 500) => {
    const s = String(v ?? '').trim();
    if (s.length > max || /[\r\n]/.test(s)) throw new Error('Invalid value');
    return s;
  };
  if (input.enabled !== undefined) next.enabled = input.enabled === true;
  if (input.issuer !== undefined) next.issuer = input.issuer ? httpsUrl(text(input.issuer), 'The issuer', true) : '';
  if (input.clientId !== undefined) next.clientId = text(input.clientId, 255);
  if (input.scopes !== undefined) {
    const scopes = text(input.scopes).split(/\s+/).filter(Boolean);
    if (!scopes.includes('openid')) scopes.unshift('openid');
    if (scopes.some(s => !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(s))) throw new Error('Invalid scope');
    next.scopes = scopes.join(' ');
  }
  if (input.usernameClaim !== undefined) {
    const claim = text(input.usernameClaim, 64);
    if (!/^[A-Za-z0-9_:.-]+$/.test(claim)) throw new Error('The username claim must be a claim name, e.g. preferred_username or email');
    next.usernameClaim = claim;
  }
  if (input.stripDomain !== undefined) next.stripDomain = input.stripDomain === true;
  if (input.domains !== undefined) {
    const list = (Array.isArray(input.domains) ? input.domains : String(input.domains ?? '').split(/[\s,;]+/))
      .map(d => String(d).trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
    if (list.length > 50 || list.some(d => !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d))) {
      throw new Error('Allowed domains must be domain names such as contoso.com');
    }
    next.domains = Array.from(new Set(list));
  }
  if (input.gui !== undefined) next.gui = input.gui === true;
  if (input.portal !== undefined) next.portal = input.portal === true;
  if (input.buttonLabel !== undefined) next.buttonLabel = text(input.buttonLabel, 80) || OIDC_DEFAULTS.buttonLabel;
  if (input.publicUrl !== undefined) next.publicUrl = input.publicUrl ? httpsUrl(text(input.publicUrl), 'The public address', true) : '';
  if (next.enabled) {
    if (!next.issuer) throw new Error('Enter the issuer URL of your identity provider');
    if (!next.clientId) throw new Error('Enter the client (application) ID');
    if (!next.gui && !next.portal) throw new Error('Allow single sign-on for the web GUI, the file portal, or both');
    if (next.stripDomain && !next.domains.length) throw new Error('List the domains whose addresses may sign in without their domain (e.g. contoso.com)');
  }
  db.setSetting(OIDC_SETTING, JSON.stringify(next));
  if (input.clientSecret !== undefined) db.setSetting(OIDC_SECRET_SETTING, String(input.clientSecret));
  forgetOidcCaches();
  return publicOidcSettings(db);
}

// ── discovery and keys ─────────────────────────────────────────────────
interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string }
const discoveryCache = new Map<string, { at: number; value: Discovery }>();
const jwksCache = new Map<string, { at: number; keys: (JsonWebKey & { kid?: string })[] }>();

async function getJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  const body: unknown = await res.json();
  if (!body || typeof body !== 'object') throw new Error(`${new URL(url).host} did not answer with a JSON object`);
  return body as Record<string, unknown>;
}

export async function discover(issuer: string): Promise<Discovery> {
  const cached = discoveryCache.get(issuer);
  if (cached && Date.now() - cached.at < 3600_000) return cached.value;
  const doc = await getJson(`${issuer}/.well-known/openid-configuration`);
  for (const k of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    if (typeof doc[k] !== 'string') throw new Error(`The identity provider's configuration has no ${k}`);
  }
  const value = doc as unknown as Discovery; // the four fields are strings (checked above)
  if (value.issuer.replace(/\/+$/, '') !== issuer) throw new Error(`The identity provider says its issuer is ${value.issuer}, not ${issuer}`);
  discoveryCache.set(issuer, { at: Date.now(), value });
  return value;
}

async function signingKey(jwksUri: string, kid: unknown, alg: string): Promise<crypto.KeyObject> {
  const find = (keys: (JsonWebKey & { kid?: string })[]) => keys.find(k => (!kid || k.kid === kid) && (!k.use || k.use === 'sig') && (!k.alg || k.alg === alg));
  let entry = jwksCache.get(jwksUri);
  let key = entry && Date.now() - entry.at < 3600_000 ? find(entry.keys) : undefined;
  // unknown key id: the provider may have rotated its keys (at most once a minute)
  if (!key && (!entry || Date.now() - entry.at > 60_000)) {
    const doc = await getJson(jwksUri);
    entry = { at: Date.now(), keys: Array.isArray(doc.keys) ? doc.keys : [] };
    jwksCache.set(jwksUri, entry);
    key = find(entry.keys);
  }
  if (!key) throw new Error('The ID token is signed with a key the identity provider does not publish');
  return crypto.createPublicKey({ key, format: 'jwk' });
}

/** Verify an ID token; returns its claims. */
export async function verifyIdToken(idToken: string, opts: { discovery: Discovery; clientId: string; nonce: string; now?: number }): Promise<Record<string, unknown>> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Malformed ID token');
  const header: { alg?: unknown; kid?: unknown } = JSON.parse(Buffer.from(parts[0], 'base64url').toString()) ?? {};
  const claims: Record<string, unknown> = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) ?? {};
  const algs: Record<string, { hash: string; options?: Partial<crypto.VerifyKeyObjectInput> }> = {
    RS256: { hash: 'sha256' }, RS384: { hash: 'sha384' }, RS512: { hash: 'sha512' },
    PS256: { hash: 'sha256', options: { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } },
    ES256: { hash: 'sha256', options: { dsaEncoding: 'ieee-p1363' } }, ES384: { hash: 'sha384', options: { dsaEncoding: 'ieee-p1363' } },
  };
  // own keys only: "constructor" or "toString" is not an algorithm
  const algName = typeof header.alg === 'string' && Object.hasOwn(algs, header.alg) ? header.alg : undefined;
  if (!algName) throw new Error(`Unsupported ID token algorithm: ${String(header.alg)}`); // never "none", never HMAC
  const alg = algs[algName];
  const key = await signingKey(opts.discovery.jwks_uri, header.kid, algName);
  const ok = crypto.verify(alg.hash, Buffer.from(`${parts[0]}.${parts[1]}`), { key, ...(alg.options || {}) } as crypto.VerifyKeyObjectInput, Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('The ID token signature is not valid');
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  if (claims.iss !== opts.discovery.issuer) throw new Error('The ID token is from another issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(opts.clientId)) throw new Error('The ID token is for another application');
  if (aud.length > 1 && claims.azp && claims.azp !== opts.clientId) throw new Error('The ID token is for another application');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S < now) throw new Error('The ID token has expired');
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_S > now) throw new Error('The ID token is from the future (check the server clock)');
  if (claims.nonce !== opts.nonce) throw new Error('The ID token does not belong to this sign-in');
  return claims;
}

/** An identity that may not sign in as any SLightSFTP user (the message says why). */
export class OidcIdentityError extends Error {}

/**
 * The SLightSFTP username an identity maps to (null: no usable claim). With
 * stripDomain, only addresses in one of the allowed domains lose their domain;
 * any other address is refused (OidcIdentityError), never shortened.
 */
export function usernameFromClaims(claims: Record<string, unknown>, settings: Pick<OidcSettings, 'usernameClaim' | 'stripDomain'> & { domains?: string[] }): string | null {
  const value = claims[settings.usernameClaim];
  if (typeof value !== 'string' || !value.trim()) return null;
  // an unverified email address is not an identity
  if (settings.usernameClaim === 'email' && claims.email_verified === false) return null;
  const name = value.trim();
  if (!settings.stripDomain || !name.includes('@')) return name;
  const at = name.lastIndexOf('@');
  const domain = name.slice(at + 1).toLowerCase();
  const allowed = (settings.domains || []).map(d => d.toLowerCase());
  if (!allowed.length) throw new OidcIdentityError('Single sign-on is set to ignore the domain, but no allowed domains are listed. Ask an administrator to add them.');
  if (!allowed.includes(domain)) throw new OidcIdentityError(`${name} is not in a domain allowed to sign in here`);
  return name.slice(0, at);
}

/** The user an identity names: exactly, or by a case-insensitive match that is unique. */
function findUser(db: DatabaseManager, name: string): User | undefined {
  const exact = db.getUser(name);
  if (exact) return exact;
  const matches = db.getAllUsers().filter(u => u.username.toLowerCase() === name.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

// ── routes ───────────────────────────────────────────────────────────────
export interface OidcRouteOptions {
  /** create the session and its cookie for a signed-in user */
  startSession: (target: OidcTarget, user: User, res: Response) => void;
  logActivity: (username: string, action: string, detail: string, success: boolean) => void;
  secureCookies: () => boolean;
}

/** A sign-in in progress: kept in the browser's own (encrypted) cookie, see registerOidcRoutes. */
interface Pending { state: string; verifier: string; nonce: string; target: OidcTarget; createdAt: number; redirectUri: string }

export function callbackUrl(settings: OidcSettings, req?: Request): string {
  const base = settings.publicUrl || (req ? `${req.protocol}://${req.get('host')}` : '');
  return `${base}${CALLBACK_PATH}`;
}

export function registerOidcRoutes(app: express.Application, db: DatabaseManager, options: OidcRouteOptions): void {
  // Starting a sign-in needs no account, so the server keeps nothing about it: a list
  // here could be filled by anyone, locking everybody else out. What the callback needs
  // travels in a cookie only this process can read or make (AES-256-GCM).
  const cookieKey = crypto.randomBytes(32);
  const sealPending = (p: Pending): string => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', cookieKey, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(p), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  };
  // Each sign-in comes back once. Only digests are kept, and only so many: the oldest make
  // room, so this cannot be filled up either (the provider refuses a used code as well).
  const spent = new Set<string>();
  const spend = (state: string): boolean => {
    const digest = crypto.createHash('sha256').update(state).digest('base64');
    if (spent.has(digest)) return false;
    spent.add(digest);
    if (spent.size > MAX_SPENT_STATES) spent.delete(spent.values().next().value!);
    return true;
  };
  const openPending = (cookie: unknown): Pending | undefined => {
    try {
      const raw = Buffer.from(String(cookie || ''), 'base64url');
      const decipher = crypto.createDecipheriv('aes-256-gcm', cookieKey, raw.subarray(0, 12), { authTagLength: 16 });
      decipher.setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
    } catch {
      return undefined; // none, or not ours
    }
  };
  const landing = (target: OidcTarget) => (target === 'portal' ? '/files' : '/login');
  const fail = (res: Response, target: OidcTarget, message: string) =>
    res.redirect(303, `${landing(target)}?oidcError=${encodeURIComponent(message)}`);

  /** For the sign-in pages: whether to show the button (no secrets). */
  app.get('/auth/oidc/config', (_req, res) => {
    const s = readOidcSettings(db);
    res.json({ enabled: s.enabled, gui: s.enabled && s.gui, portal: s.enabled && s.portal, buttonLabel: s.buttonLabel });
  });

  app.get('/auth/oidc/start', async (req: Request, res: Response) => {
    const target: OidcTarget = req.query.target === 'portal' ? 'portal' : 'gui';
    const settings = readOidcSettings(db);
    if (!settings.enabled || !settings[target]) { fail(res, target, 'Single sign-on is not enabled'); return; }
    try {
      const d = await discover(settings.issuer);
      const state = crypto.randomBytes(24).toString('base64url');
      const verifier = crypto.randomBytes(32).toString('base64url');
      const nonce = crypto.randomBytes(24).toString('base64url');
      const redirectUri = callbackUrl(settings, req);
      // binds the sign-in to this browser: the callback must come back with the same cookie
      res.cookie(STATE_COOKIE, sealPending({ state, verifier, nonce, target, createdAt: Date.now(), redirectUri }), { httpOnly: true, sameSite: 'lax', secure: options.secureCookies(), maxAge: PENDING_TTL_MS, path: '/auth/oidc' });
      const url = new URL(d.authorization_endpoint);
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: settings.clientId,
        redirect_uri: redirectUri,
        scope: settings.scopes,
        state,
        nonce,
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      }).toString();
      res.redirect(302, url.toString());
    } catch (err) {
      logger.error(`OIDC: cannot start a sign-in: ${errorMessage(err)}`);
      fail(res, target, `The identity provider cannot be reached: ${errorMessage(err)}`);
    }
  });

  app.get(CALLBACK_PATH, async (req: Request, res: Response) => {
    const state = String(req.query.state || '');
    const entry = openPending(req.cookies?.[STATE_COOKIE]);
    res.clearCookie(STATE_COOKIE, { path: '/auth/oidc' });
    const target: OidcTarget = entry?.target || 'gui';
    const first = spend(state);
    if (!entry || !first || Date.now() - entry.createdAt > PENDING_TTL_MS || entry.state !== state) {
      fail(res, target, 'This sign-in expired or was started in another browser. Try again.');
      return;
    }
    if (req.query.error) {
      fail(res, target, `The identity provider refused: ${String(req.query.error_description || req.query.error).slice(0, 300)}`);
      return;
    }
    const settings = readOidcSettings(db);
    const ip = req.ip;
    const guard = getLoginGuard(db);
    const action = target === 'portal' ? 'PORTAL_LOGIN' : 'WEB_LOGIN_SUCCESS';
    const failed = target === 'portal' ? 'PORTAL_LOGIN_FAILED' : 'WEB_LOGIN_FAILED';
    try {
      if (!settings.enabled || !settings[target]) throw Object.assign(new Error('Single sign-on is not enabled'), { quiet: true });
      if (guard.isBanned(ip)) throw Object.assign(new Error(TOO_MANY_ATTEMPTS), { quiet: true });
      const d = await discover(settings.issuer);
      const secret = db.getSetting(OIDC_SECRET_SETTING) || '';
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: String(req.query.code || ''),
        redirect_uri: entry.redirectUri,
        client_id: settings.clientId,
        code_verifier: entry.verifier,
        ...(secret ? { client_secret: secret } : {}),
      });
      const tokenRes = await fetch(d.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      const tokens: { id_token?: unknown; error?: unknown; error_description?: unknown } = await tokenRes.json().catch(() => ({})) ?? {};
      if (!tokenRes.ok || typeof tokens.id_token !== 'string') {
        throw new Error(`The identity provider did not issue a token: ${tokens.error_description || tokens.error || tokenRes.status}`);
      }
      const claims = await verifyIdToken(tokens.id_token, { discovery: d, clientId: settings.clientId, nonce: entry.nonce });
      let name: string | null;
      try {
        name = usernameFromClaims(claims, settings);
      } catch (err) {
        if (!(err instanceof OidcIdentityError)) throw err;
        const who = String(claims[settings.usernameClaim] || 'unknown');
        options.logActivity(who, failed, `single sign-on: ${errorMessage(err)}`, false);
        throw Object.assign(new Error(errorMessage(err)), { quiet: true });
      }
      if (!name) throw new Error(`The identity has no usable "${settings.usernameClaim}" claim`);
      const user = findUser(db, name);
      if (!user) {
        options.logActivity(name, failed, 'single sign-on: no such SLightSFTP user', false);
        throw Object.assign(new Error(`${name} has no SLightSFTP account. Ask an administrator to create one.`), { quiet: true });
      }
      const allowed = target === 'portal' ? user.portalEnabled : user.guiEnabled;
      if (!allowed) {
        options.logActivity(user.username, failed, `single sign-on: ${target === 'portal' ? 'web file access' : 'GUI access'} not enabled`, false);
        throw Object.assign(new Error(target === 'portal' ? 'Web file access is not enabled for your account' : 'GUI access is not enabled for your account'), { quiet: true });
      }
      const problem = accountProblemMessage(user);
      if (problem) {
        options.logActivity(user.username, failed, `single sign-on: ${signInRefusal(user)}`, false);
        throw Object.assign(new Error(problem), { quiet: true });
      }
      if (!userIpAllowed(user, ip)) {
        options.logActivity(user.username, failed, 'single sign-on: IP not allowed', false);
        throw Object.assign(new Error('Sign-in is not allowed from this address'), { quiet: true });
      }
      guard.recordSuccess(ip);
      options.startSession(target, user, res);
      options.logActivity(user.username, action, `single sign-on (${new URL(settings.issuer).host})`, true);
      res.redirect(303, target === 'portal' ? '/files' : '/');
    } catch (err) {
      if (!errorField(err, 'quiet')) {
        logger.warn(`OIDC sign-in failed: ${errorMessage(err)}`);
        options.logActivity('unknown', failed, `single sign-on: ${errorMessage(err)}`.slice(0, 500), false);
      }
      fail(res, target, errorMessage(err));
    }
  });
}

/** Clear the discovery / key caches (tests, settings changes). */
export function forgetOidcCaches(): void {
  discoveryCache.clear();
  jwksCache.clear();
}
