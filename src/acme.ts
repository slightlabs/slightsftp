/**
 * Free, automatically renewed certificates from Let's Encrypt (or any ACME
 * CA, RFC 8555) for the web GUI / file portal / WebDAV (HTTPS) and FTPS.
 *
 * HTTP-01 validation: the CA fetches http://<domain>/.well-known/acme-challenge/<token>
 * on port 80. The web server answers that path, and while a certificate is being
 * issued SLightSFTP also listens on the configured HTTP port (80 by default) when
 * it is free, so either forward port 80 to the server or let it bind 80 itself.
 *
 * The account key and the certificate live in the certificate folder next to
 * config.db (acme-account.key, acme.crt, acme.key); the tlsCertPath /
 * tlsKeyPath settings point at them, so every TLS listener uses the certificate.
 * It is renewed 30 days before it expires and applied without a restart.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { DatabaseManager } from './database';
import { getCertificateDir } from './tls';
import logger from './logger';
import { errorMessage, errorCode } from './service-errors';

const subtle = crypto.webcrypto.subtle as SubtleCrypto;

export const ACME_DIRECTORIES: Record<string, string> = {
  production: 'https://acme-v02.api.letsencrypt.org/directory',
  staging: 'https://acme-staging-v02.api.letsencrypt.org/directory',
};
export const ACME_SETTING = 'acme';
export const ACME_STATUS_SETTING = 'acmeStatus';
export const ACCOUNT_KEY_FILE = 'acme-account.key';
export const ACME_CERT_FILE = 'acme.crt';
export const ACME_KEY_FILE = 'acme.key';
const RENEW_BEFORE_MS = 30 * 24 * 3600_000;
const CHALLENGE_PATH = '/.well-known/acme-challenge/';

export interface AcmeSettings {
  enabled: boolean;
  domains: string[];
  email: string;
  /** "production", "staging" or the directory URL of another ACME CA */
  directory: string;
  /** port to answer HTTP-01 challenges on while issuing (0: only through the web server) */
  httpPort: number;
  /** the CA's terms of service were accepted */
  agreeTos: boolean;
}

export interface AcmeStatus {
  state: 'off' | 'pending' | 'valid' | 'error';
  domains?: string[];
  notAfter?: string;
  /** directory URL of the CA that issued the certificate in use */
  directory?: string;
  lastAttemptAt?: string;
  lastError?: string;
}

export const ACME_DEFAULTS: AcmeSettings = { enabled: false, domains: [], email: '', directory: 'production', httpPort: 80, agreeTos: false };

// ── settings ────────────────────────────────────────────────────────────
const DOMAIN = /^(?=.{1,253}$)(?!-)(?:[a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/;

export function readAcmeSettings(db: DatabaseManager): AcmeSettings {
  try {
    const raw = db.getSetting(ACME_SETTING);
    return raw ? { ...ACME_DEFAULTS, ...JSON.parse(raw) } : { ...ACME_DEFAULTS };
  } catch {
    return { ...ACME_DEFAULTS };
  }
}

/** Validate and store; returns the cleaned settings. */
export function saveAcmeSettings(db: DatabaseManager, input: Partial<AcmeSettings>): AcmeSettings {
  const current = readAcmeSettings(db);
  const next: AcmeSettings = { ...current };
  if (input.enabled !== undefined) next.enabled = input.enabled === true;
  if (input.agreeTos !== undefined) next.agreeTos = input.agreeTos === true;
  if (input.domains !== undefined) {
    const list = (Array.isArray(input.domains) ? input.domains : String(input.domains).split(/[\s,]+/))
      .map(d => String(d).trim().toLowerCase().replace(/\.$/, '')).filter(Boolean);
    const bad = list.find(d => !DOMAIN.test(d));
    if (bad) throw new Error(`"${bad}" is not a domain name (wildcards and IP addresses need DNS validation, which is not supported)`);
    if (list.length > 20) throw new Error('At most 20 domain names');
    next.domains = [...new Set(list)];
  }
  if (input.email !== undefined) {
    const email = String(input.email).trim();
    if (email && (email.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email))) throw new Error('Enter a valid email address (or leave it empty)');
    next.email = email;
  }
  if (input.directory !== undefined) {
    const dir = String(input.directory).trim();
    if (!ACME_DIRECTORIES[dir]) {
      let url: URL;
      try { url = new URL(dir); } catch { throw new Error('The ACME directory must be "production", "staging" or an https:// URL'); }
      if (url.protocol !== 'https:') throw new Error('The ACME directory URL must use https://');
    }
    next.directory = dir;
  }
  if (input.httpPort !== undefined) {
    const port = Number(input.httpPort);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('The challenge port must be between 0 and 65535');
    next.httpPort = port;
  }
  if (next.enabled) {
    if (!next.domains.length) throw new Error('Enter the domain name(s) the certificate is for');
    if (!next.agreeTos) throw new Error('Accept the certificate authority\'s terms of service');
  }
  db.setSetting(ACME_SETTING, JSON.stringify(next));
  return next;
}

export function readAcmeStatus(db: DatabaseManager): AcmeStatus {
  try {
    const raw = db.getSetting(ACME_STATUS_SETTING);
    return raw ? JSON.parse(raw) : { state: 'off' };
  } catch {
    return { state: 'off' };
  }
}

function writeStatus(db: DatabaseManager, status: AcmeStatus): void {
  db.setSetting(ACME_STATUS_SETTING, JSON.stringify(status));
}

export function directoryUrl(settings: Pick<AcmeSettings, 'directory'>): string {
  return ACME_DIRECTORIES[settings.directory] || settings.directory;
}

// ── HTTP-01 challenge responses (served by the web server and the port-80 helper) ──
const challenges = new Map<string, string>();

/** The key authorization for a challenge token, or undefined. */
export function challengeResponse(token: string): string | undefined {
  return challenges.get(token);
}

/** Express/http handler for /.well-known/acme-challenge/<token>; false when the path is not a challenge. */
export function answerChallenge(urlPath: string, res: http.ServerResponse): boolean {
  if (!urlPath.startsWith(CHALLENGE_PATH)) return false;
  const answer = challengeResponse(urlPath.slice(CHALLENGE_PATH.length));
  res.statusCode = answer ? 200 : 404;
  res.setHeader('Content-Type', answer ? 'application/octet-stream' : 'text/plain');
  res.end(answer ?? 'Not found');
  return true;
}

/** Listen on `port` for challenge requests while issuing; null when the port is taken or not allowed. */
async function challengeServer(port: number): Promise<http.Server | null> {
  if (!port) return null;
  const server = http.createServer((req, res) => {
    if (!answerChallenge(new URL(req.url || '/', 'http://x').pathname, res)) {
      res.statusCode = 404;
      res.end();
    }
  });
  return new Promise(resolve => {
    server.once('error', (err: unknown) => {
      logger.info(`ACME: not listening on port ${port} for challenges (${errorCode(err) || errorMessage(err)}); they must reach the web server`);
      resolve(null);
    });
    server.listen(port, () => resolve(server));
  });
}

// ── a small RFC 8555 client ──────────────────────────────────────────────
const b64u = (data: ArrayBuffer | Uint8Array | string) =>
  Buffer.from(typeof data === 'string' ? Buffer.from(data) : data instanceof Uint8Array ? data : new Uint8Array(data)).toString('base64url');

interface AcmeDirectory { newNonce: string; newAccount: string; newOrder: string; meta?: { termsOfService?: string } }

export class AcmeError extends Error {
  constructor(message: string, public type?: string, public status?: number) { super(message); }
}

export class AcmeClient {
  private dir: AcmeDirectory | null = null;
  private nonce: string | null = null;
  private kid: string | null = null;
  private jwk: JsonWebKey | null = null;

  constructor(private readonly directoryUrl: string, private readonly accountKey: CryptoKeyPair) {}

  private async directory(): Promise<AcmeDirectory> {
    if (!this.dir) {
      const res = await fetch(this.directoryUrl);
      if (!res.ok) throw new AcmeError(`The ACME directory ${this.directoryUrl} answered ${res.status}`);
      this.dir = await res.json() as AcmeDirectory;
    }
    return this.dir;
  }

  private async publicJwk(): Promise<JsonWebKey> {
    if (!this.jwk) {
      const { crv, kty, x, y } = await subtle.exportKey('jwk', this.accountKey.publicKey);
      this.jwk = { crv, kty, x, y };
    }
    return this.jwk;
  }

  /** RFC 7638 thumbprint, for key authorizations. */
  async thumbprint(): Promise<string> {
    const { crv, kty, x, y } = await this.publicJwk();
    return b64u(crypto.createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest());
  }

  private async freshNonce(): Promise<string> {
    if (this.nonce) { const n = this.nonce; this.nonce = null; return n; }
    const res = await fetch((await this.directory()).newNonce, { method: 'HEAD' });
    const n = res.headers.get('replay-nonce');
    if (!n) throw new AcmeError('The ACME server sent no nonce');
    return n;
  }

  /** A signed POST (payload undefined = POST-as-GET). */
  async post(url: string, payload: unknown, retry = true): Promise<{ status: number; headers: Headers; body: AcmeObject | null; text: string }> {
    const protectedHeader: Record<string, unknown> = { alg: 'ES256', nonce: await this.freshNonce(), url };
    if (this.kid) protectedHeader.kid = this.kid;
    else protectedHeader.jwk = await this.publicJwk();
    const p = b64u(JSON.stringify(protectedHeader));
    const pl = payload === undefined ? '' : b64u(JSON.stringify(payload));
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.accountKey.privateKey, Buffer.from(`${p}.${pl}`));
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/jose+json' },
      body: JSON.stringify({ protected: p, payload: pl, signature: b64u(sig) }),
    });
    const next = res.headers.get('replay-nonce');
    if (next) this.nonce = next;
    const text = await res.text();
    let body: AcmeObject | null = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (!res.ok) {
      if (retry && body?.type === 'urn:ietf:params:acme:error:badNonce') return this.post(url, payload, false);
      throw new AcmeError(body?.detail || `ACME request failed (${res.status})`, body?.type, res.status);
    }
    return { status: res.status, headers: res.headers, body, text };
  }

  async termsOfService(): Promise<string | undefined> {
    return (await this.directory()).meta?.termsOfService;
  }

  async account(email: string): Promise<string> {
    const res = await this.post((await this.directory()).newAccount, {
      termsOfServiceAgreed: true,
      ...(email ? { contact: [`mailto:${email}`] } : {}),
    });
    this.kid = res.headers.get('location');
    if (!this.kid) throw new AcmeError('The ACME server did not return an account URL');
    return this.kid;
  }

  private async poll(url: string, done: (body: AcmeObject) => boolean, what: string, timeoutMs = 120_000): Promise<AcmeObject> {
    const deadline = Date.now() + timeoutMs;
    for (let delay = 500; ; delay = Math.min(delay * 2, 5000)) {
      const body = requireBody((await this.post(url, undefined)).body, what);
      if (body.status === 'invalid') {
        const problem = body.error?.detail || body.challenges?.find(c => c.error)?.error?.detail;
        throw new AcmeError(`${what} failed${problem ? `: ${problem}` : ''}`);
      }
      if (done(body)) return body;
      if (Date.now() > deadline) throw new AcmeError(`Timed out waiting for ${what}`);
      await new Promise(r => setTimeout(r, delay));
    }
  }

  /**
   * Order a certificate for `domains`, answering HTTP-01 challenges through
   * `respond` (token -> key authorization). Returns the PEM chain.
   */
  async issue(domains: string[], csrDer: Buffer, respond: { set(token: string, value: string): void; delete(token: string): void }): Promise<string> {
    const dir = await this.directory();
    const order = await this.post(dir.newOrder, { identifiers: domains.map(value => ({ type: 'dns', value })) });
    const orderUrl = order.headers.get('location')!;
    const thumb = await this.thumbprint();
    const tokens: string[] = [];
    try {
      for (const authzUrl of requireBody(order.body, 'the order').authorizations ?? []) {
        const authz = requireBody((await this.post(authzUrl, undefined)).body, 'an authorization');
        if (authz.status === 'valid') continue;
        const challenge = authz.challenges?.find(c => c.type === 'http-01');
        if (!challenge) throw new AcmeError(`No HTTP validation offered for ${authz.identifier?.value}`);
        respond.set(challenge.token, `${challenge.token}.${thumb}`);
        tokens.push(challenge.token);
        await this.post(challenge.url, {});
        await this.poll(authzUrl, b => b.status === 'valid', `Validation of ${authz.identifier?.value}`);
      }
    } finally {
      for (const t of tokens) respond.delete(t);
    }
    let current = await this.poll(orderUrl, b => b.status === 'ready' || b.status === 'valid', 'the order');
    if (current.status === 'ready') {
      await this.post(String(current.finalize), { csr: b64u(csrDer) });
      current = await this.poll(orderUrl, b => b.status === 'valid', 'the certificate');
    }
    const cert = await this.post(String(current.certificate), undefined);
    return cert.text;
  }
}

/** The fields of ACME objects (RFC 8555: orders, authorizations, problems) this client reads. */
interface AcmeObject {
  type?: string;
  detail?: string;
  status?: string;
  error?: { detail?: string };
  identifier?: { value?: string };
  authorizations?: string[];
  challenges?: { type: string; url: string; token: string; error?: { detail?: string } }[];
  finalize?: string;
  certificate?: string;
}

function requireBody(body: AcmeObject | null, what: string): AcmeObject {
  if (!body) throw new AcmeError(`The ACME server sent no data for ${what}`);
  return body;
}

// ── keys and the CSR ─────────────────────────────────────────────────────
async function loadOrCreateAccountKey(file: string): Promise<CryptoKeyPair> {
  let pem: string;
  if (fs.existsSync(file)) {
    pem = fs.readFileSync(file, 'utf8');
  } else {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, pem, { mode: 0o600 });
  }
  const keyObject = crypto.createPrivateKey(pem);
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
  const privateKey = await subtle.importKey('pkcs8', keyObject.export({ type: 'pkcs8', format: 'der' }), algorithm, true, ['sign']);
  const publicKey = await subtle.importKey('spki', crypto.createPublicKey(keyObject).export({ type: 'spki', format: 'der' }), algorithm, true, ['verify']);
  return { privateKey, publicKey };
}

/** A new RSA-2048 key (widest client support, old FTPS clients included) and its CSR. */
export async function createCsr(domains: string[]): Promise<{ keyPem: string; csrDer: Buffer }> {
  const x509 = require('@peculiar/x509');
  x509.cryptoProvider.set(crypto.webcrypto);
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', publicExponent: new Uint8Array([1, 0, 1]), modulusLength: 2048 };
  const keys = await subtle.generateKey(algorithm, true, ['sign', 'verify']) as CryptoKeyPair;
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: `CN=${domains[0]}`,
    keys,
    signingAlgorithm: algorithm,
    extensions: [new x509.SubjectAlternativeNameExtension(domains.map((value: string) => ({ type: 'dns', value })))],
  });
  const pkcs8 = Buffer.from(await subtle.exportKey('pkcs8', keys.privateKey));
  const keyPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString('base64').replace(/(.{64})/g, '$1\n').trim()}\n-----END PRIVATE KEY-----\n`;
  return { keyPem, csrDer: Buffer.from(csr.rawData) };
}

/** Expiry and names of a PEM certificate (the first in a chain). */
export function describeCertificate(pem: string): { notAfter: Date; domains: string[]; issuer: string } {
  const x = new crypto.X509Certificate(pem);
  const domains = (x.subjectAltName || '').split(',').map(s => s.trim()).filter(s => s.startsWith('DNS:')).map(s => s.slice(4).toLowerCase());
  return { notAfter: new Date(x.validTo), domains, issuer: x.issuer || '' };
}

// ── issuing and renewing ─────────────────────────────────────────────────
export interface IssuedCertificate { key: string; cert: string; notAfter: Date; domains: string[] }

export interface AcmeManagerOptions {
  /** a new certificate is in place (apply it to running TLS servers) */
  onIssued?: (cert: IssuedCertificate) => void;
  log?: (action: string, detail: string, success: boolean) => void;
  /** for tests: the client to use */
  clientFactory?: (directoryUrl: string, accountKey: CryptoKeyPair) => Pick<AcmeClient, 'account' | 'issue'>;
}

export class AcmeManager {
  private timer: NodeJS.Timeout | null = null;
  private firstCheck: NodeJS.Timeout | null = null;
  private running: Promise<IssuedCertificate | null> | null = null;

  constructor(private readonly db: DatabaseManager, private readonly options: AcmeManagerOptions = {}) {}

  private get dir(): string { return getCertificateDir(); }
  get certPath(): string { return path.join(this.dir, ACME_CERT_FILE); }
  get keyPath(): string { return path.join(this.dir, ACME_KEY_FILE); }

  /** Check twice a day (and shortly after start-up) whether a certificate is needed. */
  start(checkEveryMs = 12 * 3600_000, firstCheckMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.renewIfDue(); }, checkEveryMs);
    this.timer.unref?.();
    this.firstCheck = setTimeout(() => { void this.renewIfDue(); }, firstCheckMs);
    this.firstCheck.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.firstCheck) clearTimeout(this.firstCheck);
    this.timer = null;
    this.firstCheck = null;
  }

  /** Whether the current certificate is missing, for other names, from another CA, or due for renewal. */
  isDue(settings = readAcmeSettings(this.db), now = Date.now()): boolean {
    if (!settings.enabled || !settings.domains.length) return false;
    if (!fs.existsSync(this.certPath) || !fs.existsSync(this.keyPath)) return true;
    try {
      const { notAfter, domains, issuer } = describeCertificate(fs.readFileSync(this.certPath, 'utf8'));
      const sameNames = settings.domains.length === domains.length && settings.domains.every(d => domains.includes(d));
      const wanted = directoryUrl(settings);
      // certificates from before the CA was recorded: Let's Encrypt's staging ones say so themselves
      const issuedBy = readAcmeStatus(this.db).directory ?? (/\(STAGING\)/i.test(issuer) ? ACME_DIRECTORIES.staging : wanted);
      return !sameNames || issuedBy !== wanted || notAfter.getTime() - now < RENEW_BEFORE_MS;
    } catch {
      return true;
    }
  }

  /** Renew when due; never throws (the outcome is in the status and the log). */
  async renewIfDue(): Promise<IssuedCertificate | null> {
    if (!this.isDue()) return null;
    try {
      return await this.issueNow();
    } catch {
      return null;
    }
  }

  /** Get a certificate now (one at a time); throws on failure. */
  issueNow(): Promise<IssuedCertificate | null> {
    if (!this.running) {
      this.running = this.issue().finally(() => { this.running = null; });
    }
    return this.running;
  }

  private async issue(): Promise<IssuedCertificate | null> {
    const settings = readAcmeSettings(this.db);
    if (!settings.enabled) return null;
    if (!settings.agreeTos) throw new Error('Accept the certificate authority\'s terms of service first');
    const started = new Date().toISOString();
    writeStatus(this.db, { ...readAcmeStatus(this.db), state: 'pending', domains: settings.domains, lastAttemptAt: started, lastError: undefined });
    const helper = await challengeServer(settings.httpPort);
    try {
      const accountKey = await loadOrCreateAccountKey(path.join(this.dir, ACCOUNT_KEY_FILE));
      const url = directoryUrl(settings);
      const client = this.options.clientFactory ? this.options.clientFactory(url, accountKey) : new AcmeClient(url, accountKey);
      await client.account(settings.email);
      const { keyPem, csrDer } = await createCsr(settings.domains);
      const chain = await client.issue(settings.domains, csrDer, challenges);
      const { notAfter, domains } = describeCertificate(chain);
      // the key must belong to the certificate before anything is replaced
      if (!new crypto.X509Certificate(chain).checkPrivateKey(crypto.createPrivateKey(keyPem))) throw new Error('The certificate does not match its key');
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(`${this.keyPath}.new`, keyPem, { mode: 0o600 });
      fs.writeFileSync(`${this.certPath}.new`, chain);
      fs.renameSync(`${this.keyPath}.new`, this.keyPath);
      fs.renameSync(`${this.certPath}.new`, this.certPath);
      this.db.setSetting('tlsCertPath', this.certPath);
      this.db.setSetting('tlsKeyPath', this.keyPath);
      writeStatus(this.db, { state: 'valid', domains, notAfter: notAfter.toISOString(), directory: url, lastAttemptAt: started });
      logger.info(`ACME: certificate for ${domains.join(', ')} issued, valid until ${notAfter.toISOString()}`);
      this.options.log?.('CERTIFICATE_ISSUED', domains.join(', '), true);
      const issued = { key: keyPem, cert: chain, notAfter, domains };
      this.options.onIssued?.(issued);
      return issued;
    } catch (err) {
      const message = errorMessage(err);
      const previous = readAcmeStatus(this.db);
      writeStatus(this.db, { ...previous, state: 'error', lastAttemptAt: started, lastError: message });
      logger.error(`ACME: could not get a certificate for ${settings.domains.join(', ')}: ${message}`);
      this.options.log?.('CERTIFICATE_FAILED', `${settings.domains.join(', ')}: ${message}`, false);
      throw err;
    } finally {
      await new Promise<void>(r => (helper ? helper.close(() => r()) : r()));
    }
  }
}

// ── what the admin GUI shows ──────────────────────────────────────────────
export function describeAcme(db: DatabaseManager) {
  return {
    settings: readAcmeSettings(db),
    status: readAcmeStatus(db),
    directories: ACME_DIRECTORIES,
  };
}
