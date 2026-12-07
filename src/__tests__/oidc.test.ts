/**
 * Single sign-on (oidc.ts) against a local OpenID Connect provider, through the
 * real web server routes: settings and the secret, the sign-in for the web GUI
 * and the portal, and every way an ID token or a sign-in must be refused.
 */
import request from 'supertest';
import * as crypto from 'crypto';
import { DatabaseManager } from '../database';
import { WebServer } from '../web-server';
import { OIDC_SECRET_SETTING, OidcIdentityError, forgetOidcCaches, publicOidcSettings, saveOidcSettings, usernameFromClaims, verifyIdToken } from '../oidc';
import { publicSettings } from '../settings-policy';
import { startFakeOidc, FakeOidc } from './helpers/fake-oidc';

jest.mock('../logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
  requestContext: new (require('async_hooks').AsyncLocalStorage)(),
}));

jest.setTimeout(30000);

const serverManager: any = {
  on: jest.fn(), off: jest.fn(), emit: jest.fn(),
  getActiveSessions: jest.fn().mockReturnValue([]),
  isListenerRunning: jest.fn().mockReturnValue(false),
  startListener: jest.fn(), stopListener: jest.fn(),
};

const CLIENT = 'slightsftp-test';
const SECRET = 'Client-Secret-1';

describe('settings', () => {
  let db: DatabaseManager;
  beforeEach(async () => { db = new DatabaseManager(':memory:'); await db.init(); });
  afterEach(() => db.close());

  test('the client secret is stored encrypted and never shown', () => {
    saveOidcSettings(db, { issuer: 'https://login.microsoftonline.com/tenant/v2.0/', clientId: 'abc', clientSecret: 'S3cret' });
    expect(db.getSetting(OIDC_SECRET_SETTING)).toBe('S3cret');
    expect(publicOidcSettings(db)).toMatchObject({ issuer: 'https://login.microsoftonline.com/tenant/v2.0', hasClientSecret: true });
    expect(JSON.stringify(publicOidcSettings(db))).not.toContain('S3cret');
    expect(publicSettings(db.getAllSettings())[OIDC_SECRET_SETTING]).toBeUndefined();
    saveOidcSettings(db, { clientId: 'def' });
    expect(publicOidcSettings(db).hasClientSecret).toBe(true);
    saveOidcSettings(db, { clientSecret: '' });
    expect(publicOidcSettings(db).hasClientSecret).toBe(false);
  });

  test('validated', () => {
    expect(saveOidcSettings(db, { scopes: 'email profile' }).scopes).toBe('openid email profile');
    const bad: Array<[any, RegExp]> = [
      [{ issuer: 'http://idp.example.com' }, /https/],
      [{ issuer: 'not a url' }, /URL/],
      [{ usernameClaim: 'a b' }, /claim/],
      [{ publicUrl: 'ftp://x' }, /https/],
      [{ enabled: true, issuer: '' }, /issuer/],
      [{ enabled: true, issuer: 'https://idp.example.com', clientId: '' }, /client/],
      [{ enabled: true, issuer: 'https://idp.example.com', clientId: 'x', gui: false, portal: false }, /web GUI, the file portal/],
      [{ buttonLabel: 'a\nb' }, /Invalid/],
    ];
    for (const [input, message] of bad) expect(() => saveOidcSettings(db, input)).toThrow(message);
  });

  test('username from claims', () => {
    expect(usernameFromClaims({ preferred_username: 'alice@contoso.com' }, { usernameClaim: 'preferred_username', stripDomain: true, domains: ['contoso.com'] })).toBe('alice');
    expect(usernameFromClaims({ preferred_username: 'Alice@CONTOSO.com' }, { usernameClaim: 'preferred_username', stripDomain: true, domains: ['contoso.com'] })).toBe('Alice');
    // only an allowed domain is stripped: anyone else's "alice" is refused, never shortened
    expect(() => usernameFromClaims({ preferred_username: 'alice@gmail.com' }, { usernameClaim: 'preferred_username', stripDomain: true, domains: ['contoso.com'] })).toThrow(OidcIdentityError);
    expect(() => usernameFromClaims({ preferred_username: 'alice@contoso.com' }, { usernameClaim: 'preferred_username', stripDomain: true })).toThrow(/no allowed domains/);
    expect(usernameFromClaims({ preferred_username: 'alice@gmail.com' }, { usernameClaim: 'preferred_username', stripDomain: false, domains: [] })).toBe('alice@gmail.com');
    expect(usernameFromClaims({ email: 'bob@x.com', email_verified: false }, { usernameClaim: 'email', stripDomain: false })).toBeNull();
    expect(usernameFromClaims({ email: 'bob@x.com', email_verified: true }, { usernameClaim: 'email', stripDomain: false })).toBe('bob@x.com');
    expect(usernameFromClaims({}, { usernameClaim: 'upn', stripDomain: false })).toBeNull();
  });
});

describe('ID token checks', () => {
  test('HMAC and unknown algorithms are refused (no key confusion)', async () => {
    const d = { issuer: 'https://idp', authorization_endpoint: '', token_endpoint: '', jwks_uri: 'https://idp/jwks' };
    const b = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const head = `${b({ alg: 'HS256' })}.${b({ iss: 'https://idp', aud: 'c', exp: 9e9, nonce: 'n' })}`;
    const token = `${head}.${crypto.createHmac('sha256', 'x').update(head).digest('base64url')}`;
    await expect(verifyIdToken(token, { discovery: d, clientId: 'c', nonce: 'n' })).rejects.toThrow(/Unsupported/);
    await expect(verifyIdToken('a.b', { discovery: d, clientId: 'c', nonce: 'n' })).rejects.toThrow(/Malformed/);
    // names every object has are not algorithms either
    for (const alg of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const forged = `${b({ alg })}.${b({ iss: 'https://idp', aud: 'c', exp: 9e9, nonce: 'n' })}.AAAA`;
      await expect(verifyIdToken(forged, { discovery: d, clientId: 'c', nonce: 'n' })).rejects.toThrow(/Unsupported/);
    }
  });
});

describe('sign-in through the web server', () => {
  let db: DatabaseManager;
  let idp: FakeOidc;
  let app: any;

  beforeAll(async () => { idp = await startFakeOidc({ clientId: CLIENT, clientSecret: SECRET }); });
  afterAll(async () => { await idp.close(); });

  beforeEach(async () => {
    forgetOidcCaches();
    db = new DatabaseManager(':memory:');
    await db.init();
    db.createUser({ username: 'alice', password: 'Alice-Pass-123', passwordEnabled: true, guiEnabled: true });
    db.updateUser('alice', { portalEnabled: true } as any);
    db.createUser({ username: 'bob', password: 'Bob-Pass-1234', passwordEnabled: true, guiEnabled: false });
    saveOidcSettings(db, { enabled: true, issuer: idp.issuer, clientId: CLIENT, clientSecret: SECRET, stripDomain: true, domains: ['contoso.com'], buttonLabel: 'Sign in with Contoso' });
    app = new WebServer(db, serverManager, 0).getApp();
  });
  afterEach(() => db.close());

  /** start → provider → callback; returns the final response and the agent */
  async function signIn(target: 'gui' | 'portal', agent = request.agent(app)) {
    const start = await agent.get(`/auth/oidc/start?target=${target}`);
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.location);
    expect(authorize.origin).toBe(idp.issuer);
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    const atIdp = await fetch(authorize, { redirect: 'manual' });
    const back = new URL(atIdp.headers.get('location')!);
    const res = await agent.get(back.pathname + back.search);
    return { res, agent, back };
  }

  test('the sign-in pages learn whether to show the button, and nothing secret', async () => {
    const res = await request(app).get('/auth/oidc/config');
    expect(res.body).toEqual({ enabled: true, gui: true, portal: true, buttonLabel: 'Sign in with Contoso' });
  });

  test('web GUI: alice@contoso.com signs in as alice; client secret and PKCE are sent', async () => {
    const { res, agent } = await signIn('gui');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/');
    expect((await agent.get('/api/users')).status).toBe(200);
    const sent = idp.tokenRequests[idp.tokenRequests.length - 1];
    expect(sent.get('client_secret')).toBe(SECRET);
    expect(sent.get('code_verifier')).toMatch(/^[\w-]{43}$/);
    const log = db.getRecentActivities(undefined, 10).find(a => a.action === 'WEB_LOGIN_SUCCESS');
    expect(log).toMatchObject({ username: 'alice', success: true });
    expect(log!.path).toContain('single sign-on');
  });

  test('portal: a portal session, not an admin one', async () => {
    const { res, agent } = await signIn('portal');
    expect(res.headers.location).toBe('/files');
    expect((await agent.get('/portal/api/me')).status).toBe(200);
    expect((await agent.get('/api/users')).status).toBe(401);
  });

  test('no SLightSFTP account, or no GUI access: refused with the reason', async () => {
    idp.nextUser = { sub: 'u-2', preferred_username: 'mallory@contoso.com' };
    let { res, agent } = await signIn('gui');
    expect(res.headers.location).toMatch(/^\/login\?oidcError=.*mallory.*no%20SLightSFTP%20account/);
    expect((await agent.get('/api/users')).status).toBe(401);
    idp.nextUser = { sub: 'u-3', preferred_username: 'bob@contoso.com' };
    ({ res, agent } = await signIn('gui'));
    expect(decodeURIComponent(res.headers.location)).toContain('GUI access is not enabled');
    ({ res } = await signIn('portal'));
    expect(decodeURIComponent(res.headers.location)).toMatch(/^\/files\?oidcError=Web file access is not enabled/);
    idp.nextUser = { sub: 'u-1', preferred_username: 'alice@contoso.com' };
  });

  test('another domain\'s "alice" (one issuer for every account, e.g. Google) does not become alice', async () => {
    idp.nextUser = { sub: 'u-9', preferred_username: 'alice@gmail.com' };
    const { res, agent } = await signIn('gui');
    expect(decodeURIComponent(res.headers.location)).toContain('not in a domain allowed');
    expect((await agent.get('/api/users')).status).toBe(401);
    expect(db.getRecentActivities(undefined, 10).find(a => a.action === 'WEB_LOGIN_FAILED')).toMatchObject({ username: 'alice@gmail.com' });
    idp.nextUser = { sub: 'u-1', preferred_username: 'alice@contoso.com' };
  });

  test('a case-insensitive match only signs in when it names one account', async () => {
    db.createUser({ username: 'Carol', password: 'Carol-Pass-123', passwordEnabled: true, guiEnabled: true });
    idp.nextUser = { sub: 'u-5', preferred_username: 'carol@contoso.com' };
    let { res } = await signIn('gui');
    expect(res.headers.location).toBe('/');
    db.createUser({ username: 'CAROL', password: 'Carol-Pass-123', passwordEnabled: true, guiEnabled: true });
    ({ res } = await signIn('gui'));
    expect(decodeURIComponent(res.headers.location)).toContain('no SLightSFTP account');
    idp.nextUser = { sub: 'u-1', preferred_username: 'alice@contoso.com' };
  });

  test('ignoring the domain needs a list of allowed domains', () => {
    expect(() => saveOidcSettings(db, { domains: [] })).toThrow(/List the domains/);
    expect(() => saveOidcSettings(db, { domains: ['not a domain'] })).toThrow(/domain names/);
    expect(saveOidcSettings(db, { domains: 'Contoso.com, @fabrikam.com' as any }).domains).toEqual(['contoso.com', 'fabrikam.com']);
  });

  test.each([
    ['signature', /signature is not valid|key the identity provider does not publish/],
    ['audience', /another application/],
    ['issuer', /another issuer/],
    ['expired', /expired/],
    ['nonce', /does not belong to this sign-in/],
    ['alg-none', /Unsupported/],
  ] as const)('a bad ID token (%s) does not sign in', async (tamper, reason) => {
    idp.tamper = tamper;
    const { res, agent } = await signIn('gui');
    expect(decodeURIComponent(res.headers.location)).toMatch(reason);
    expect((await agent.get('/api/users')).status).toBe(401);
    expect(db.getRecentActivities(undefined, 10).some(a => a.action === 'WEB_LOGIN_FAILED')).toBe(true);
  });

  test('the callback must come back to the browser that started it, once', async () => {
    const victim = request.agent(app);
    const start = await victim.get('/auth/oidc/start?target=gui');
    const atIdp = await fetch(start.headers.location, { redirect: 'manual' });
    const back = new URL(atIdp.headers.get('location')!);
    // an attacker's browser (no state cookie) cannot use the code
    const other = await request.agent(app).get(back.pathname + back.search);
    expect(decodeURIComponent(other.headers.location)).toContain('started in another browser');
    // and the state is spent: the victim's own retry fails too
    const replay = await victim.get(back.pathname + back.search);
    expect(decodeURIComponent(replay.headers.location)).toContain('expired');
    expect((await victim.get('/api/users')).status).toBe(401);
  });

  test('the provider refuses; the client secret is wrong; single sign-on off', async () => {
    idp.refuse = 'User cancelled';
    let { res } = await signIn('gui');
    expect(decodeURIComponent(res.headers.location)).toContain('User cancelled');
    saveOidcSettings(db, { clientSecret: 'wrong' });
    ({ res } = await signIn('gui'));
    expect(decodeURIComponent(res.headers.location)).toContain('bad client secret');
    saveOidcSettings(db, { portal: false });
    const start = await request(app).get('/auth/oidc/start?target=portal');
    expect(decodeURIComponent(start.headers.location)).toContain('not enabled');
    expect((await request(app).get('/auth/oidc/config')).body.portal).toBe(false);
  });

  test('settings API: admin only, secret hidden, redirect URI shown', async () => {
    const admin = request.agent(app);
    // alice has GUI access via password too
    await admin.post('/api/login').send({ username: 'alice', password: 'Alice-Pass-123' }).expect(200);
    const got = await admin.get('/api/oidc');
    expect(got.body).toMatchObject({ enabled: true, hasClientSecret: true, redirectUri: expect.stringMatching(/\/auth\/oidc\/callback$/) });
    expect(JSON.stringify(got.body)).not.toContain(SECRET);
    const put = await admin.put('/api/oidc').send({ publicUrl: 'https://files.example.com' });
    expect(put.body.redirectUri).toBe('https://files.example.com/auth/oidc/callback');
    expect((await admin.put('/api/oidc').send({ issuer: 'http://insecure.example.com' })).status).toBe(400);
    expect((await request(app).get('/api/oidc')).status).toBe(401);
  });
});
