/**
 * Production hardening of the web server: HSTS only with a certificate
 * browsers trust, listening on one address, and the setting that controls it.
 */
import * as crypto from 'crypto';
import * as net from 'net';
import * as https from 'https';
import request from 'supertest';
import { DatabaseManager } from '../database';
import { WebServer } from '../web-server';
import { HSTS_HEADER, cleanBindAddress, isSelfSigned, shouldSendHsts } from '../http-security';
import { validateSetting } from '../settings-policy';
import { generateSelfSigned } from '../tls';

jest.mock('../logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
  requestContext: new (require('async_hooks').AsyncLocalStorage)(),
}));

const x509 = require('@peculiar/x509');
x509.cryptoProvider.set(crypto.webcrypto);

const fakeServerManager: any = {
  on: jest.fn(), off: jest.fn(), emit: jest.fn(),
  getActiveSessions: jest.fn().mockReturnValue([]),
  isListenerRunning: jest.fn().mockReturnValue(false),
  stopAllListeners: jest.fn(), startAllEnabledListeners: jest.fn(),
};

/** A certificate for localhost signed by a separate test CA (like Let's Encrypt), with its key. */
async function caSigned(): Promise<{ key: string; cert: string }> {
  const subtle = crypto.webcrypto.subtle;
  const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
  const ca = await subtle.generateKey(alg, true, ['sign', 'verify']);
  const leaf = await subtle.generateKey(alg, true, ['sign', 'verify']);
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: crypto.randomBytes(8).toString('hex'),
    subject: 'CN=localhost',
    issuer: 'CN=Test CA',
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 86_400_000),
    publicKey: leaf.publicKey,
    signingKey: ca.privateKey,
    signingAlgorithm: alg,
    extensions: [new x509.SubjectAlternativeNameExtension([{ type: 'dns', value: 'localhost' }])],
  });
  const pkcs8 = Buffer.from(await subtle.exportKey('pkcs8', leaf.privateKey)).toString('base64');
  const key = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join('\n')}\n-----END PRIVATE KEY-----\n`;
  return { key, cert: cert.toString('pem') + '\n' };
}

async function newDb() {
  const db = new DatabaseManager(':memory:');
  await db.init();
  return db;
}

let selfSigned: { key: string; cert: string };
let trusted: { key: string; cert: string };
beforeAll(async () => {
  selfSigned = await generateSelfSigned();
  trusted = await caSigned();
});

describe('HSTS', () => {
  test('tells self-signed certificates from CA-issued ones', () => {
    expect(isSelfSigned(selfSigned.cert)).toBe(true);
    expect(isSelfSigned(trusted.cert)).toBe(false);
    expect(isSelfSigned('not a certificate')).toBe(true); // unreadable: be safe, no HSTS
    expect(shouldSendHsts(undefined)).toBe(false);
    expect(shouldSendHsts(selfSigned)).toBe(false);
    expect(shouldSendHsts(trusted)).toBe(true);
  });

  test('plain HTTP: no HSTS header', async () => {
    const db = await newDb();
    const web = new WebServer(db, fakeServerManager, 0);
    const res = await request(web.getApp()).get('/files');
    expect(res.headers['strict-transport-security']).toBeUndefined();
    db.close();
  });

  test('self-signed HTTPS: no HSTS (it would remove "proceed anyway" from the browser warning)', async () => {
    const db = await newDb();
    const web = new WebServer(db, fakeServerManager, 0, { tls: selfSigned });
    expect(web.sendsHsts()).toBe(false);
    const res = await request(web.getApp()).get('/files');
    expect(res.headers['strict-transport-security']).toBeUndefined();
    db.close();
  });

  test('a trusted certificate sends HSTS, and a renewal from self-signed turns it on without a restart', async () => {
    const db = await newDb();
    const web = new WebServer(db, fakeServerManager, 0, { tls: selfSigned });
    expect(web.updateCertificate(trusted)).toBe(true); // e.g. Let's Encrypt issued
    expect(web.sendsHsts()).toBe(true);
    const res = await request(web.getApp()).get('/files');
    expect(res.headers['strict-transport-security']).toBe(HSTS_HEADER);
    // also on API errors, which browsers see too
    const api = await request(web.getApp()).get('/api/users');
    expect(api.status).toBe(401);
    expect(api.headers['strict-transport-security']).toBe(HSTS_HEADER);
    db.close();
  });

  test('over a real HTTPS connection with a trusted certificate', async () => {
    const db = await newDb();
    const web = new WebServer(db, fakeServerManager, 0, { tls: trusted, host: '127.0.0.1' });
    await web.start();
    try {
      const port = (web as any).server.address().port;
      const header = await new Promise<string | undefined>((resolve, reject) => {
        https.get({ host: '127.0.0.1', port, path: '/files', rejectUnauthorized: false }, res => {
          res.resume();
          resolve(res.headers['strict-transport-security'] as string | undefined);
        }).on('error', reject);
      });
      expect(header).toBe(HSTS_HEADER);
    } finally {
      await web.stop();
      db.close();
    }
  });
});

describe('listen address', () => {
  test('cleanBindAddress accepts empty, IPv4 and IPv6 (bracketed too), and refuses names', () => {
    expect(cleanBindAddress('')).toBe('');
    expect(cleanBindAddress(undefined)).toBe('');
    expect(cleanBindAddress(' 127.0.0.1 ')).toBe('127.0.0.1');
    expect(cleanBindAddress('::1')).toBe('::1');
    expect(cleanBindAddress('[::1]')).toBe('::1');
    expect(() => cleanBindAddress('localhost')).toThrow(/not an IP address/);
    expect(() => cleanBindAddress('10.0.0.300')).toThrow(/not an IP address/);
    expect(() => cleanBindAddress('0.0.0.0; rm -rf /')).toThrow(/not an IP address/);
  });

  test('the webBindAddress setting is writable and validated', () => {
    expect(validateSetting('webBindAddress', '')).toBeNull();
    expect(validateSetting('webBindAddress', '127.0.0.1')).toBeNull();
    expect(validateSetting('webBindAddress', 'my-host')).toMatch(/not an IP address/);
  });

  test('the generic settings API refuses an invalid address', async () => {
    const db = await newDb();
    db.createUser({ username: 'admin', password: 'Admin#2026', passwordEnabled: true, publicKey: '', guiEnabled: true });
    const web = new WebServer(db, fakeServerManager, 0);
    const agent = request.agent(web.getApp());
    await agent.post('/api/login').send({ username: 'admin', password: 'Admin#2026' }).expect(200);
    await agent.put('/api/settings/webBindAddress').send({ value: 'nonsense' }).expect(400);
    await agent.put('/api/settings/webBindAddress').send({ value: '127.0.0.1' }).expect(200);
    expect(db.getSetting('webBindAddress')).toBe('127.0.0.1');
    db.close();
  });

  test('bound to 127.0.0.1, the server listens there only and the URL names it', async () => {
    const db = await newDb();
    const web = new WebServer(db, fakeServerManager, 0, { host: '127.0.0.1' });
    await web.start();
    try {
      const addr = (web as any).server.address() as net.AddressInfo;
      expect(addr.address).toBe('127.0.0.1');
      expect(web.getUrl()).toBe(`http://127.0.0.1:${web.getPort()}`);
      await request(`http://127.0.0.1:${addr.port}`).get('/files').expect(200);
    } finally {
      await web.stop();
      db.close();
    }
  });

  test('IPv6 addresses are bracketed in the URL; a wildcard address shows localhost', async () => {
    const db = await newDb();
    expect(new WebServer(db, fakeServerManager, 4000, { host: '::1' }).getUrl()).toBe('http://[::1]:4000');
    expect(new WebServer(db, fakeServerManager, 4000, { host: '0.0.0.0' }).getUrl()).toBe('http://localhost:4000');
    expect(new WebServer(db, fakeServerManager, 4000).getUrl()).toBe('http://localhost:4000');
    expect(new WebServer(db, fakeServerManager, 4000).getUrl('files.example.com')).toBe('http://files.example.com:4000');
    db.close();
  });

  test('an invalid address is refused when the server is created', async () => {
    const db = await newDb();
    expect(() => new WebServer(db, fakeServerManager, 0, { host: 'bogus' })).toThrow(/not an IP address/);
    db.close();
  });
});
