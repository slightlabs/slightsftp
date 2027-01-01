/**
 * Let's Encrypt / ACME (acme.ts): settings, HTTP-01 challenge answers (web
 * server and the port-80 helper), issuing and renewing with a stand-in CA that
 * signs our real CSR, failures that leave the current certificate in place,
 * and renewed certificates reaching running HTTPS and FTPS servers without a
 * restart. The real protocol against Pebble (Let's Encrypt's test CA) is in
 * acme-pebble.test.ts.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as tls from 'tls';
import { Client as FtpClient } from 'basic-ftp';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { WebServer } from '../web-server';
import { FTPServer } from '../ftp-server';
import {
  ACME_CERT_FILE, ACME_KEY_FILE, ACME_SETTING, AcmeClient, AcmeError, AcmeManager, answerChallenge, challengeResponse, createCsr,
  describeCertificate, readAcmeSettings, readAcmeStatus, saveAcmeSettings,
} from '../acme';
import { generateSelfSigned, getServerCertificate, setCertificateDir } from '../tls';
import { getFreePort, makeTempDir, removeDir } from './helpers/test-env';

jest.setTimeout(60000);

const x509 = require('../x509').loadX509();
const subtle = crypto.webcrypto.subtle;

/** A tiny CA that signs CSRs, valid for `days`. */
async function makeCa() {
  const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
  const keys = await subtle.generateKey(alg, true, ['sign', 'verify']);
  return {
    async sign(csrDer: Buffer, days = 90): Promise<string> {
      const csr = new x509.Pkcs10CertificateRequest(csrDer);
      const san = csr.extensions.find((e: any) => e instanceof x509.SubjectAlternativeNameExtension);
      const cert = await x509.X509CertificateGenerator.create({
        serialNumber: crypto.randomBytes(8).toString('hex'),
        subject: csr.subject,
        issuer: 'CN=Test CA',
        notBefore: new Date(Date.now() - 60_000),
        notAfter: new Date(Date.now() + days * 86_400_000),
        publicKey: csr.publicKey,
        signingKey: keys.privateKey,
        signingAlgorithm: alg,
        extensions: san ? [san] : [],
      });
      return cert.toString('pem') + '\n';
    },
  };
}

const httpGet = (port: number, p: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p }, res => {
    let body = '';
    res.on('data', d => { body += d; });
    res.on('end', () => resolve({ status: res.statusCode!, body }));
  }).on('error', reject);
});

describe('settings', () => {
  let db: DatabaseManager;
  beforeEach(async () => { db = new DatabaseManager(':memory:'); await db.init(); });
  afterEach(() => db.close());

  test('defaults: off, Let\'s Encrypt, challenges on port 80', () => {
    expect(readAcmeSettings(db)).toEqual({ enabled: false, domains: [], email: '', directory: 'production', httpPort: 80, agreeTos: false });
  });

  test('cleaned and validated', () => {
    const s = saveAcmeSettings(db, { domains: ' Files.Example.com, www.example.com.  files.example.com' as any, email: 'ops@example.com', directory: 'staging', httpPort: 8080 });
    expect(s.domains).toEqual(['files.example.com', 'www.example.com']);
    expect(JSON.parse(db.getSetting(ACME_SETTING)!)).toMatchObject({ directory: 'staging', httpPort: 8080 });
    const bad: Array<[any, RegExp]> = [
      [{ domains: ['*.example.com'] }, /not a domain name/],
      [{ domains: ['10.0.0.1'] }, /not a domain name/],
      [{ domains: ['localhost'] }, /not a domain name/],
      [{ email: 'not-an-email' }, /valid email/],
      [{ email: 'a@' + 'a.'.repeat(50_000) + '@' }, /valid email/], // refused by length, without backtracking
      [{ directory: 'http://insecure.example/dir' }, /https/],
      [{ directory: 'nonsense' }, /production/],
      [{ httpPort: 70000 }, /between 0 and 65535/],
      [{ enabled: true, domains: [] }, /domain name/],
      [{ enabled: true, agreeTos: false }, /terms of service/],
    ];
    for (const [input, message] of bad) expect(() => saveAcmeSettings(db, input)).toThrow(message);
    expect(saveAcmeSettings(db, { directory: 'https://ca.example.org/acme/directory' }).directory).toBe('https://ca.example.org/acme/directory');
    expect(saveAcmeSettings(db, { enabled: true, agreeTos: true }).enabled).toBe(true);
  });
});

describe('issuing and renewing', () => {
  let dir: string;
  let db: DatabaseManager;
  let challengePort: number;
  let ca: Awaited<ReturnType<typeof makeCa>>;
  const seen: string[] = [];

  /** Stands in for the CA: checks the challenge answer on the helper port, then signs. */
  const fakeClient = (days = 90, fail?: string) => () => ({
    account: jest.fn(async () => 'https://ca.example/acct/1'),
    issue: jest.fn(async (domains: string[], csrDer: Buffer, respond: any) => {
      respond.set('tok-123', 'tok-123.thumb');
      const answer = await httpGet(challengePort, '/.well-known/acme-challenge/tok-123');
      seen.push(`${answer.status}:${answer.body}`);
      respond.delete('tok-123');
      if (fail) throw new Error(fail);
      return ca.sign(csrDer, days);
    }),
  });

  beforeAll(async () => { ca = await makeCa(); });
  beforeEach(async () => {
    dir = makeTempDir('acme');
    setCertificateDir(dir);
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    challengePort = await getFreePort();
    saveAcmeSettings(db, { enabled: true, agreeTos: true, domains: ['files.example.com'], httpPort: challengePort, directory: 'staging' });
  });
  afterEach(() => { db.close(); removeDir(dir); });

  test('a certificate is issued, stored, put in use, and not renewed again until due', async () => {
    const issued = jest.fn();
    const log = jest.fn();
    const manager = new AcmeManager(db, { clientFactory: fakeClient(), onIssued: issued, log });
    expect(manager.isDue()).toBe(true);
    const cert = await manager.issueNow();

    expect(seen.pop()).toBe('200:tok-123.thumb'); // answered on the challenge port while issuing
    expect(cert!.domains).toEqual(['files.example.com']);
    expect(fs.readFileSync(path.join(dir, ACME_CERT_FILE), 'utf8')).toBe(cert!.cert);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, ACME_KEY_FILE)).mode & 0o077).toBe(0);
    expect(fs.statSync(path.join(dir, 'acme-account.key')).size).toBeGreaterThan(100);
    expect(db.getSetting('tlsCertPath')).toBe(path.join(dir, ACME_CERT_FILE));
    expect(db.getSetting('tlsKeyPath')).toBe(path.join(dir, ACME_KEY_FILE));
    // every TLS listener now loads it
    const inUse = await getServerCertificate({ certPath: db.getSetting('tlsCertPath'), keyPath: db.getSetting('tlsKeyPath') });
    expect(inUse.selfSigned).toBe(false);
    expect(new crypto.X509Certificate(inUse.cert).subjectAltName).toBe('DNS:files.example.com');
    expect(readAcmeStatus(db)).toMatchObject({ state: 'valid', domains: ['files.example.com'] });
    expect(issued).toHaveBeenCalledWith(expect.objectContaining({ key: expect.stringContaining('PRIVATE KEY') }));
    expect(log).toHaveBeenCalledWith('CERTIFICATE_ISSUED', 'files.example.com', true);

    expect(manager.isDue()).toBe(false);
    expect(await manager.renewIfDue()).toBeNull();
    // the challenge is gone once the order is done
    expect(challengeResponse('tok-123')).toBeUndefined();
    // due again: 30 days before expiry, or when the names change
    expect(manager.isDue(readAcmeSettings(db), Date.now() + 61 * 86_400_000)).toBe(true);
    saveAcmeSettings(db, { domains: ['files.example.com', 'www.example.com'] });
    expect(manager.isDue()).toBe(true);
    saveAcmeSettings(db, { enabled: false });
    expect(manager.isDue()).toBe(false);
  });

  test('a failure is reported and the current certificate stays in place', async () => {
    await new AcmeManager(db, { clientFactory: fakeClient(10) }).issueNow();
    const before = fs.readFileSync(path.join(dir, ACME_CERT_FILE), 'utf8');
    const log = jest.fn();
    const manager = new AcmeManager(db, { clientFactory: fakeClient(90, 'Validation of files.example.com failed: connection refused'), log });
    expect(manager.isDue()).toBe(true); // 10 days left
    await expect(manager.issueNow()).rejects.toThrow('connection refused');
    expect(fs.readFileSync(path.join(dir, ACME_CERT_FILE), 'utf8')).toBe(before);
    const status = readAcmeStatus(db);
    expect(status).toMatchObject({ state: 'error', lastError: expect.stringContaining('connection refused') });
    expect(status.notAfter).toBeDefined(); // what is still in use
    expect(log).toHaveBeenCalledWith('CERTIFICATE_FAILED', expect.stringContaining('connection refused'), false);
    expect(await manager.renewIfDue()).toBeNull(); // the scheduled check never throws
  });

  test('two requests at once share one order', async () => {
    const factory = fakeClient();
    let orders = 0;
    const manager = new AcmeManager(db, { clientFactory: (...a) => { orders++; return factory(); } });
    const [a, b] = await Promise.all([manager.issueNow(), manager.issueNow()]);
    expect(a).toBe(b);
    expect(orders).toBe(1);
  });

  test('a busy challenge port is not fatal (the web server answers instead)', async () => {
    const blocker = http.createServer().listen(challengePort);
    await new Promise(r => blocker.once('listening', r));
    try {
      let answered = '';
      const manager = new AcmeManager(db, {
        clientFactory: () => ({
          account: async () => 'x',
          issue: async (_d: string[], csr: Buffer, respond: any) => {
            respond.set('t2', 't2.k');
            const res = { statusCode: 0, headers: {} as any, setHeader(k: string, v: string) { this.headers[k] = v; }, end(b: string) { answered = b; } } as any;
            expect(answerChallenge('/.well-known/acme-challenge/t2', res)).toBe(true);
            respond.delete('t2');
            return ca.sign(csr);
          },
        }),
      });
      await manager.issueNow();
      expect(answered).toBe('t2.k');
    } finally {
      blocker.close();
    }
  });

  test('self-signed certificates and certificate requests can be made in one process, in any order', async () => {
    for (let i = 0; i < 2; i++) {
      const { key, cert } = await generateSelfSigned(['files.example.com']);
      const parsed = new crypto.X509Certificate(cert);
      expect(parsed.verify(parsed.publicKey)).toBe(true);
      expect(parsed.checkPrivateKey(crypto.createPrivateKey(key))).toBe(true);
      expect(parsed.ca).toBe(false);
      expect(parsed.subject).toBe('CN=SLightSFTP\nO=SLightSFTP');
      expect(parsed.checkHost('files.example.com')).toBe('files.example.com');
      expect(parsed.checkHost('localhost')).toBe('localhost');
      expect(parsed.checkIP('127.0.0.1')).toBe('127.0.0.1');
      expect(parsed.checkIP('::1')).toBe('::1');
      const { csrDer } = await createCsr(['files.example.com']);
      expect(await new x509.Pkcs10CertificateRequest(csrDer).verify()).toBe(true);
    }
  });

  test('createCsr: an RSA key and a request naming every domain', async () => {
    const { keyPem, csrDer } = await createCsr(['a.example.com', 'b.example.com']);
    const csr = new x509.Pkcs10CertificateRequest(csrDer);
    expect(await csr.verify()).toBe(true);
    expect(csr.subject).toBe('CN=a.example.com');
    expect(crypto.createPrivateKey(keyPem).asymmetricKeyType).toBe('rsa');
    const pem = await ca.sign(csrDer);
    expect(describeCertificate(pem).domains).toEqual(['a.example.com', 'b.example.com']);
  });
});

describe('a renewed certificate reaches running servers without a restart', () => {
  let dir: string;
  let db: DatabaseManager;
  let ca: Awaited<ReturnType<typeof makeCa>>;
  beforeAll(async () => { ca = await makeCa(); });
  beforeEach(async () => {
    dir = makeTempDir('acme-swap');
    setCertificateDir(dir);
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
  });
  afterEach(() => { db.close(); removeDir(dir); });

  const peer = (port: number, starttls?: boolean) => new Promise<string>((resolve, reject) => {
    if (!starttls) {
      const s = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => { resolve(s.getPeerX509Certificate()!.fingerprint256); s.end(); });
      s.on('error', reject);
      return;
    }
    const client = new FtpClient();
    client.access({ host: '127.0.0.1', port, user: 'nobody', password: 'x', secure: true, secureOptions: { rejectUnauthorized: false } })
      .catch(() => undefined)
      .finally(() => {
        const socket: any = (client as any).ftp.socket;
        const fp = socket?.getPeerX509Certificate?.()?.fingerprint256;
        client.close();
        fp ? resolve(fp) : reject(new Error('no TLS'));
      });
  });

  const newCert = async () => {
    const { keyPem, csrDer } = await createCsr(['files.example.com']);
    const cert = await ca.sign(csrDer);
    return { key: keyPem, cert, fp: new crypto.X509Certificate(cert).fingerprint256 };
  };

  test('HTTPS web server', async () => {
    const port = await getFreePort();
    const web = new WebServer(db, new ServerManager(db), port, { tls: await getServerCertificate() });
    await web.start();
    try {
      const before = await peer(port);
      const next = await newCert();
      expect(web.updateCertificate(next)).toBe(true);
      expect(await peer(port)).toBe(next.fp);
      expect(before).not.toBe(next.fp);
    } finally {
      await web.stop();
    }
  });

  test('a plain-HTTP web server answers challenges and ignores certificate updates', async () => {
    const port = await getFreePort();
    const web = new WebServer(db, new ServerManager(db), port);
    await web.start();
    try {
      const manager = new AcmeManager(db, {
        clientFactory: () => ({
          account: async () => 'x',
          issue: async (_d: string[], csr: Buffer, respond: any) => {
            respond.set('web-token', 'web-token.key');
            const r = await httpGet(port, '/.well-known/acme-challenge/web-token');
            expect(r).toEqual({ status: 200, body: 'web-token.key' });
            expect((await httpGet(port, '/.well-known/acme-challenge/unknown')).status).toBe(404);
            respond.delete('web-token');
            return ca.sign(csr);
          },
        }),
      });
      saveAcmeSettings(db, { enabled: true, agreeTos: true, domains: ['files.example.com'], httpPort: 0 });
      const cert = await manager.issueNow();
      expect(web.updateCertificate(cert!)).toBe(false);
    } finally {
      await web.stop();
    }
  });

  test('explicit FTPS listener', async () => {
    const port = await getFreePort();
    const id = db.createListener({ name: 'FTPS', protocol: 'FTP', bindingIp: '127.0.0.1', port, enabled: true, tlsMode: 'required' } as any);
    const manager = new ServerManager(db);
    await manager.startListener(id);
    try {
      const before = await peer(port, true);
      const next = await newCert();
      expect(manager.updateCertificate(next)).toBe(1);
      expect(await peer(port, true)).toBe(next.fp);
      expect(before).not.toBe(next.fp);
    } finally {
      await manager.stopAllListeners();
    }
    expect(new FTPServer(db.getListener(id)!, db).updateCertificate({ key: 'k', cert: 'c' })).toBe(false); // not started
  });
});

describe('AcmeClient protocol (an in-process ACME server that checks every request)', () => {
  let server: http.Server;
  let base: string;
  let ca: Awaited<ReturnType<typeof makeCa>>;
  const state = {
    nonces: new Set<string>(),
    rejectNextNonce: true,
    accountJwk: null as any,
    challengePosted: false,
    finalized: false,
    cert: '',
    requests: [] as string[],
    expectedKeyAuth: '',
    respondSeen: '',
    respond: null as Map<string, string> | null,
  };
  const nonce = () => { const n = crypto.randomBytes(12).toString('base64url'); state.nonces.add(n); return n; };

  const verifyJws = (url: string, body: any) => {
    const header = JSON.parse(Buffer.from(body.protected, 'base64url').toString());
    if (header.alg !== 'ES256') throw new Error('alg');
    if (header.url !== url) throw new Error('url mismatch');
    if (!state.nonces.delete(header.nonce)) return { badNonce: true } as any;
    if (header.jwk && header.kid) throw new Error('jwk and kid');
    const jwk = header.jwk || (header.kid === `${base}/acct/1` ? state.accountJwk : null);
    if (!jwk) throw new Error('unknown account');
    const ok = crypto.verify('sha256', Buffer.from(`${body.protected}.${body.payload}`), { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(body.signature, 'base64url'));
    if (!ok) throw new Error('bad signature');
    return { header, payload: body.payload ? JSON.parse(Buffer.from(body.payload, 'base64url').toString()) : undefined, jwk };
  };

  beforeAll(async () => {
    ca = await makeCa();
    server = http.createServer((req, res) => {
      const url = `${base}${req.url}`;
      const reply = (status: number, json: any, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', 'replay-nonce': nonce(), ...headers });
        res.end(typeof json === 'string' ? json : JSON.stringify(json));
      };
      if (req.method === 'GET' && req.url === '/dir') return reply(200, { newNonce: `${base}/nonce`, newAccount: `${base}/acct`, newOrder: `${base}/order`, meta: { termsOfService: 'https://ca.example/tos' } });
      if (req.method === 'HEAD' && req.url === '/nonce') { res.writeHead(200, { 'replay-nonce': nonce() }); return res.end(); }
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', async () => {
        try {
          if (req.headers['content-type'] !== 'application/jose+json') return reply(415, { type: 'malformed' });
          const v = verifyJws(url, JSON.parse(raw));
          if ((v as any).badNonce || (state.rejectNextNonce && req.url === '/acct')) {
            state.rejectNextNonce = false;
            return reply(400, { type: 'urn:ietf:params:acme:error:badNonce', detail: 'bad nonce' });
          }
          state.requests.push(req.url!);
          switch (req.url) {
            case '/acct':
              if (!v.payload.termsOfServiceAgreed) return reply(403, { type: 'urn:ietf:params:acme:error:userActionRequired', detail: 'accept the terms' });
              state.accountJwk = v.jwk;
              return reply(201, { status: 'valid', contact: v.payload.contact }, { location: `${base}/acct/1` });
            case '/order':
              expect(v.payload.identifiers).toEqual([{ type: 'dns', value: 'files.example.com' }]);
              return reply(201, { status: 'pending', authorizations: [`${base}/authz/1`], finalize: `${base}/order/1/finalize` }, { location: `${base}/order/1` });
            case '/authz/1':
              return reply(200, { status: state.challengePosted ? 'valid' : 'pending', identifier: { type: 'dns', value: 'files.example.com' },
                challenges: [{ type: 'dns-01', url: `${base}/chall/dns`, token: 'nope' }, { type: 'http-01', url: `${base}/chall/1`, token: 'tokA' }] });
            case '/chall/1': {
              // what the CA would fetch from http://<domain>/.well-known/acme-challenge/tokA
              const { crv, kty, x, y } = state.accountJwk;
              const thumb = crypto.createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
              state.expectedKeyAuth = `tokA.${thumb}`;
              state.respondSeen = state.respond!.get('tokA') || '';
              state.challengePosted = true;
              return reply(200, { type: 'http-01', status: 'processing', token: 'tokA' });
            }
            case '/order/1':
              return reply(200, { status: state.finalized ? 'valid' : state.challengePosted ? 'ready' : 'pending', finalize: `${base}/order/1/finalize`, ...(state.finalized ? { certificate: `${base}/cert/1` } : {}) });
            case '/order/1/finalize':
              state.cert = await ca.sign(Buffer.from(v.payload.csr, 'base64url'));
              state.finalized = true;
              return reply(200, { status: 'processing' });
            case '/cert/1':
              res.writeHead(200, { 'content-type': 'application/pem-certificate-chain', 'replay-nonce': nonce() });
              return res.end(state.cert);
          }
          reply(404, { type: 'malformed', detail: 'unknown' });
        } catch (err: any) {
          reply(400, { type: 'urn:ietf:params:acme:error:malformed', detail: err.message });
        }
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(() => new Promise(r => server.close(r)));

  test('account, order, http-01, finalize and download, every request signed', async () => {
    const { privateKey, publicKey } = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const client = new AcmeClient(`${base}/dir`, { privateKey, publicKey });
    expect(await client.termsOfService()).toBe('https://ca.example/tos');
    expect(await client.account('ops@example.com')).toBe(`${base}/acct/1`); // after one badNonce retry
    const respond = new Map<string, string>();
    state.respond = respond;
    const { keyPem, csrDer } = await createCsr(['files.example.com']);
    const chain = await client.issue(['files.example.com'], csrDer, respond);

    expect(state.respondSeen).toBe(state.expectedKeyAuth); // the right key authorization was being served
    expect(respond.size).toBe(0); // and withdrawn afterwards
    expect(new crypto.X509Certificate(chain).checkPrivateKey(crypto.createPrivateKey(keyPem))).toBe(true);
    expect(state.requests).toEqual(expect.arrayContaining(['/acct', '/order', '/authz/1', '/chall/1', '/order/1', '/order/1/finalize', '/cert/1']));
  });

  test('errors carry the CA\'s explanation', async () => {
    const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const client = new AcmeClient(`${base}/dir`, keys);
    // signed with a key the server never saw, under the known account URL
    (client as any).kid = `${base}/acct/1`;
    const err = await client.post(`${base}/order`, { identifiers: [] }).catch(e => e);
    expect(err).toBeInstanceOf(AcmeError);
    expect(err.message).toBe('bad signature');
    expect(err.type).toBe('urn:ietf:params:acme:error:malformed');
    await expect(new AcmeClient(`${base}/missing`, keys).account('')).rejects.toThrow(/The ACME directory .* answered 4\d\d/);
  });
});
