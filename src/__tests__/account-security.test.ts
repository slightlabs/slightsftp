/**
 * account-security.test.ts — accounts that are turned off or expire, two-factor
 * recovery codes, and two-factor sign-in the administrator requires, checked
 * through every way in with real clients.
 */
import * as fs from 'fs';
import * as path from 'path';
import request from 'supertest';
import * as ftp from 'basic-ftp';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { WebServer } from '../web-server';
import { accountProblem, cleanExpiry } from '../account-status';
import { getLoginGuard } from '../login-guard';
import { assertAdminRemains } from '../gui-roles';
import { SessionStore } from '../sessions';
import { RECOVERY_CODE_COUNT, checkSecondFactor, confirmTotpSetup, mustSetUpTwoFactor, publicUser, renewRecoveryCodes, twoFactorRequired } from '../two-factor';
import { generateTotpSecret, totp } from '../totp';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir, waitFor } from './helpers/test-env';

const SftpClient = require('ssh2-sftp-client');
jest.setTimeout(30000);

const PAST = new Date(Date.now() - 60_000).toISOString();
const PW = 'Some-Pass-12';

describe('expiry dates', () => {
  test('a date is the last day the account works; a time is taken as it is; empty is never', () => {
    const end = new Date(cleanExpiry('2027-01-31')!);
    expect([end.getFullYear(), end.getMonth(), end.getDate(), end.getHours(), end.getMinutes()]).toEqual([2027, 0, 31, 23, 59]);
    expect(cleanExpiry('2027-01-31T10:00:00Z')).toBe('2027-01-31T10:00:00.000Z');
    for (const empty of ['', '  ', null, undefined]) expect(cleanExpiry(empty)).toBeNull();
    for (const bad of ['tomorrow', '2027-02-30', '2027-13-01', '12', '2027-01-31Tnoon']) expect(() => cleanExpiry(bad)).toThrow('expiry date is not valid');
  });

  test('off wins over expired; the moment itself counts as expired', () => {
    expect(accountProblem({})).toBeNull();
    expect(accountProblem({ disabled: true, expiresAt: PAST })).toBe('disabled');
    expect(accountProblem({ expiresAt: '2027-01-01T00:00:00.000Z' }, Date.parse('2027-01-01T00:00:00Z') - 1)).toBeNull();
    expect(accountProblem({ expiresAt: '2027-01-01T00:00:00.000Z' }, Date.parse('2027-01-01T00:00:00Z'))).toBe('expired');
  });
});

describe('with real servers', () => {
  let dir: string;
  let db: DatabaseManager;
  let manager: ServerManager;
  let web: WebServer;
  let base: string;
  let sftpPort: number;
  let ftpPort: number;
  let admin: ReturnType<typeof request.agent>;

  const user = (name: string, extra: object = {}) => {
    const id = db.createUser({ username: name, password: PW, passwordEnabled: true, guiEnabled: true, guiRole: 'viewer', portalEnabled: true, ...extra });
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'a.txt'), 'hello');
    db.addVirtualPath({ userId: id, virtualPath: '/', localPath: root, ...FULL_VPATH_PERMS });
    for (const l of db.getAllListeners()) db.subscribeUserToListener(id, l.id!);
    return id;
  };
  const sftp = async (name: string) => {
    const c = new SftpClient();
    c.on('error', () => undefined);
    await c.connect({ host: '127.0.0.1', port: sftpPort, username: name, password: PW, readyTimeout: 4000, retries: 0 });
    return c;
  };
  const tryFtp = async (name: string) => {
    const c = new ftp.Client(4000);
    try { await c.access({ host: '127.0.0.1', port: ftpPort, user: name, password: PW }); } finally { c.close(); }
  };
  const webLogin = (name: string, totpCode?: string) => request(base).post('/api/login').send({ username: name, password: PW, totp: totpCode });
  const portalLogin = (name: string, totpCode?: string) => request(base).post('/portal/api/login').send({ username: name, password: PW, totp: totpCode });
  const dav = (name: string) => request(base).get('/webdav/a.txt').auth(name, PW);
  const save = (name: string, body: object) => admin.put(`/api/users/${name}`).send(body);
  const actions = () => db.getRecentActivities(undefined, 200).map(a => `${a.username} ${a.action} ${a.path}`).join('\n');
  /** Two-factor sign-in on, without the replay guard having seen a code. */
  const withTotp = (name: string) => {
    const secret = generateTotpSecret();
    db.updateUser(name, { totpPendingSecret: secret });
    return { secret, codes: confirmTotpSetup(db, name, totp(secret, Date.now() - 30_000))! };
  };

  beforeAll(async () => {
    dir = makeTempDir('account');
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    db.setSetting('webdavEnabled', 'true');
    db.createUser({ username: 'admin', password: PW, passwordEnabled: true, guiEnabled: true });
    [sftpPort, ftpPort] = [await getFreePort(), await getFreePort()];
    db.createListener({ name: 'S', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true });
    db.createListener({ name: 'F', protocol: 'FTP', bindingIp: '127.0.0.1', port: ftpPort, enabled: true });
    manager = new ServerManager(db);
    await manager.startAllEnabledListeners();
    const port = await getFreePort();
    web = new WebServer(db, manager, port);
    await web.start();
    base = `http://127.0.0.1:${port}`;
    admin = request.agent(base);
    await admin.post('/api/login').send({ username: 'admin', password: PW }).expect(200);
  });
  afterEach(() => db.setSetting('requireTwoFactor', 'off'));
  afterAll(async () => {
    await manager.stopAllListeners();
    await web.stop();
    db.close();
    removeDir(dir);
  });

  describe.each([
    ['turned off', { disabled: true }, { disabled: false }, 'Account turned off', /turned off/],
    ['expired', { expiresAt: PAST }, { expiresAt: '' }, 'Account expired', /has expired/],
  ])('an account that is %s', (label, off, on, reason, message) => {
    const name = `u-${label.replace(' ', '-')}`;

    test('loses every way in at once, and gets them back', async () => {
      user(name);
      // signed in everywhere
      const live = await sftp(name);
      let closed = false;
      live.on('close', () => { closed = true; });
      const gui = request.agent(base);
      await gui.post('/api/login').send({ username: name, password: PW }).expect(200);
      const portal = request.agent(base);
      await portal.post('/portal/api/login').send({ username: name, password: PW }).expect(200);
      const token = (await gui.post('/api/tokens').send({ name: 't' }).expect(201)).body.token;
      const share = (await portal.post('/portal/api/shares').send({ path: '/a.txt', type: 'download' })).body;
      const shareInfo = () => request(base).get(`/s/${db.listShares().find(s => s.owner === name)!.token}/info`);
      expect(share).toBeTruthy();
      await shareInfo().expect(200);
      await dav(name).expect(200);

      await save(name, off).expect(200);

      await waitFor(() => closed);
      await gui.get('/api/user').expect(401);
      await portal.get('/portal/api/me').expect(401);
      await request(base).get('/api/user').set('Authorization', `Bearer ${token}`).expect(401);
      await shareInfo().expect(404);
      await dav(name).expect(401);
      await expect(sftp(name)).rejects.toThrow();
      await expect(tryFtp(name)).rejects.toThrow();
      // someone who knows the password is told why
      expect((await webLogin(name).expect(403)).body.error).toMatch(message);
      expect((await portalLogin(name).expect(403)).body.error).toMatch(message);
      expect((await request(base).post('/api/login').send({ username: name, password: 'wrong-one' }).expect(401)).body.error).toBe('Invalid credentials');
      expect(actions()).toContain(`LOGIN_FAILED (${reason})`);
      // files stay
      expect(fs.existsSync(path.join(dir, name, 'a.txt'))).toBe(true);

      await save(name, on).expect(200);
      await (await sftp(name)).end();
      await tryFtp(name);
      await webLogin(name).expect(200);
      await portalLogin(name).expect(200);
      await shareInfo().expect(200);
      await request(base).get('/api/user').set('Authorization', `Bearer ${token}`).expect(200);
    });
  });

  test('a session that is open when the account expires is ended', async () => {
    user('eve');
    const live = await sftp('eve');
    let closed = false;
    live.on('close', () => { closed = true; });
    db.updateUser('eve', { expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    manager.disconnectInactiveUsers();
    await live.list('/');
    db.updateUser('eve', { expiresAt: PAST }); // time passing, as far as the check can tell
    manager.disconnectInactiveUsers();
    await waitFor(() => closed);
    expect(actions()).toContain('eve SESSIONS_ENDED (account expired)');
  });

  test('the API shows and checks the fields, and never the recovery codes', async () => {
    await admin.post('/api/users').send({ username: 'temp', password: PW, passwordEnabled: true, guiEnabled: false, expiresAt: '2031-05-01' }).expect(200);
    const saved = (await admin.get('/api/users/temp').expect(200)).body;
    expect(saved.disabled).toBe(false);
    expect(new Date(saved.expiresAt).getFullYear()).toBe(2031);
    await save('temp', { portalEnabled: true }).expect(200); // other changes leave it alone
    expect(db.getUser('temp')!.expiresAt).toBe(saved.expiresAt);
    expect((await save('temp', { expiresAt: 'soon' })).status).toBeGreaterThanOrEqual(400);
    expect(publicUser({ ...db.getUser('temp')!, recoveryCodes: ['x'] })).not.toHaveProperty('recoveryCodes');
  });

  test('the last administrator cannot be turned off or given an expiry', async () => {
    expect((await save('admin', { disabled: true })).body.error).toMatch(/last administrator/);
    expect((await save('admin', { expiresAt: '2031-05-01' })).body.error).toMatch(/last administrator/);
    // an administrator who will expire does not count as the one who remains
    db.createUser({ username: 'guest-admin', password: PW, passwordEnabled: true, guiEnabled: true, expiresAt: '2031-05-01T00:00:00.000Z' });
    expect(() => assertAdminRemains(db, 'admin', 'delete')).toThrow(/last administrator/);
    db.updateUser('guest-admin', { expiresAt: null });
    expect(() => assertAdminRemains(db, 'admin', 'delete')).not.toThrow();
    db.deleteUser('guest-admin');
  });

  describe('recovery codes', () => {
    test('are shown once, stored hashed, and each works once in place of a code', async () => {
      user('rico');
      const portal = request.agent(base);
      await portal.post('/portal/api/login').send({ username: 'rico', password: PW }).expect(200);
      const { secret } = (await portal.post('/portal/api/2fa/setup').expect(200)).body;
      const { recoveryCodes } = (await portal.post('/portal/api/2fa/enable').send({ code: totp(secret, Date.now() - 30_000) }).expect(200)).body;
      expect(recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);
      expect(new Set(recoveryCodes).size).toBe(RECOVERY_CODE_COUNT);
      for (const c of recoveryCodes) expect(c).toMatch(/^[A-HJKMNP-Z2-9]{4}(-[A-HJKMNP-Z2-9]{4}){2}$/);
      const stored = JSON.stringify(db.getUser('rico')!.recoveryCodes);
      expect(recoveryCodes.some((c: string) => stored.includes(c.replace(/-/g, '')))).toBe(false);

      await webLogin('rico', recoveryCodes[0]).expect(200);
      await webLogin('rico', recoveryCodes[0]).expect(401);
      await portalLogin('rico', recoveryCodes[1].toLowerCase().replace(/-/g, ' ')).expect(200); // as people type it
      expect((await portal.get('/portal/api/me')).body).toMatchObject({ totpEnabled: true, recoveryCodesLeft: 8 });
      expect(actions()).toContain('rico 2FA_RECOVERY_CODE_USED 8 left');
      getLoginGuard(db).recordSuccess('127.0.0.1');
    });

    test('new ones replace the old; that takes a valid code', () => {
      user('nora');
      const { secret, codes } = withTotp('nora');
      expect(renewRecoveryCodes(db, 'nora', '000000')).toBeNull();
      const fresh = renewRecoveryCodes(db, 'nora', totp(secret))!;
      expect(fresh).toHaveLength(RECOVERY_CODE_COUNT);
      const nora = () => db.getUser('nora')!;
      expect(checkSecondFactor(db, nora(), codes[0])).toBe('invalid');
      expect(checkSecondFactor(db, nora(), fresh[0])).toBe('ok');
      // a user object loaded before the code was used does not bring it back
      const stale = { ...nora(), recoveryCodes: [...nora().recoveryCodes!, 'x'] };
      expect(checkSecondFactor(db, stale, fresh[0])).toBe('invalid');
    });

    test('are forgotten when two-factor sign-in is turned off or reset', async () => {
      user('olga');
      const { codes } = withTotp('olga');
      await save('olga', { totpEnabled: false }).expect(200);
      expect(db.getUser('olga')).toMatchObject({ totpEnabled: false, recoveryCodes: [] });
      expect(renewRecoveryCodes(db, 'olga', codes[0])).toBeNull();
    });
  });

  describe('required two-factor sign-in', () => {
    test('an administrator needs it before requiring it of others', async () => {
      expect((await admin.put('/api/settings/requireTwoFactor').send({ value: 'all' })).body.error).toMatch(/your own account first/);
      withTotp('admin');
      await admin.put('/api/settings/requireTwoFactor').send({ value: 'gui' }).expect(200);
      expect((await admin.put('/api/settings/requireTwoFactor').send({ value: 'some' })).status).toBeGreaterThanOrEqual(400);
      expect(db.getSetting('requireTwoFactor')).toBe('gui');
      db.updateUser('admin', { totpEnabled: false });
    });

    test('who it applies to: GUI users, everyone, or members of a group', () => {
      const id = user('pia', { guiEnabled: false });
      const pia = () => db.getUser('pia')!;
      expect(twoFactorRequired(db, pia())).toBe(false);
      db.setSetting('requireTwoFactor', 'gui');
      expect(twoFactorRequired(db, pia())).toBe(false);
      expect(twoFactorRequired(db, db.getUser('admin')!)).toBe(true);
      db.setSetting('requireTwoFactor', 'all');
      expect(twoFactorRequired(db, pia())).toBe(true);
      db.setSetting('requireTwoFactor', 'off');
      const group = db.createGroup({ name: 'Finance', requireTwoFactor: true });
      db.setGroupMembers(group, [id]);
      expect(twoFactorRequired(db, pia())).toBe(true);
      expect(mustSetUpTwoFactor(db, pia())).toBe(true);
      expect(mustSetUpTwoFactor(db, pia(), { sso: true })).toBe(false);
      db.updateGroup(group, { requireTwoFactor: false });
      expect(twoFactorRequired(db, pia())).toBe(false);
    });

    test('web GUI: nothing works until it is set up, then it cannot be turned off', async () => {
      user('quin', { guiRole: 'admin' });
      const open = request.agent(base);
      await open.post('/api/login').send({ username: 'quin', password: PW }).expect(200);
      db.setSetting('requireTwoFactor', 'gui');
      // a session from before the rule is held up too
      expect((await open.get('/api/users').expect(403)).body.requireTwoFactorSetup).toBe(true);
      expect((await open.get('/').expect(302)).headers.location).toBe('/login');
      await open.post('/api/tokens').send({ name: 'way around' }).expect(403);

      const gui = request.agent(base);
      expect((await gui.post('/api/login').send({ username: 'quin', password: PW }).expect(200)).body.requireTwoFactorSetup).toBe(true);
      await gui.get('/api/users').expect(403);
      const { secret } = (await gui.post('/api/2fa/setup').expect(200)).body;
      await gui.post('/api/2fa/enable').send({ code: '000000' }).expect(400);
      const { recoveryCodes } = (await gui.post('/api/2fa/enable').send({ code: totp(secret, Date.now() - 30_000) }).expect(200)).body;
      expect(recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);
      await gui.get('/api/users').expect(200);
      await gui.get('/').expect(200);
      expect((await gui.post('/api/2fa/disable').send({ code: totp(secret) }).expect(409)).body.error).toMatch(/requires/);
      const renewed = (await gui.post('/api/2fa/recovery-codes').send({ code: totp(secret) }).expect(200)).body.recoveryCodes;
      expect(renewed).toHaveLength(RECOVERY_CODE_COUNT);
      expect(renewed).not.toEqual(recoveryCodes);
    });

    test('portal: the same, after a password change that is due; WebDAV is refused, SFTP is not affected', async () => {
      user('rosa', { guiEnabled: false, mustChangePassword: true });
      db.setSetting('requireTwoFactor', 'all');
      const portal = request.agent(base);
      const first = (await portal.post('/portal/api/login').send({ username: 'rosa', password: PW }).expect(200)).body;
      expect(first).toEqual({ success: true, username: 'rosa', requirePasswordChange: true });
      await portal.post('/portal/api/change-password').send({ newPassword: 'Another-Pass-1' }).expect(200);
      expect((await portal.get('/portal/api/me').expect(200)).body.requireTwoFactorSetup).toBe(true);
      expect((await portal.get('/portal/api/list?path=/').expect(403)).body.requireTwoFactorSetup).toBe(true);
      const { secret } = (await portal.post('/portal/api/2fa/setup').expect(200)).body;
      await portal.post('/portal/api/2fa/enable').send({ code: totp(secret, Date.now() - 30_000) }).expect(200);
      await portal.get('/portal/api/list?path=/').expect(200);
      await portal.post('/portal/api/2fa/disable').send({ code: totp(secret) }).expect(409);

      user('saul', { guiEnabled: false });
      await dav('saul').expect(403);
      await (await sftp('saul')).end();
    });

    test('a single sign-on session is not asked: that is up to the provider', async () => {
      user('tess', { guiEnabled: false });
      db.setSetting('requireTwoFactor', 'all');
      const store = new SessionStore(db, 'portal', 3_600_000);
      store.create('sso-token', { username: 'tess', createdAt: Date.now(), mustChangePassword: false, sso: true });
      store.create('pw-token', { username: 'tess', createdAt: Date.now(), mustChangePassword: false });
      const cookie = fs.readFileSync(path.join(__dirname, '../portal.ts'), 'utf8').match(/PORTAL_COOKIE = '([^']+)'/)![1];
      await request(base).get('/portal/api/list?path=/').set('Cookie', `${cookie}=sso-token`).expect(200);
      await request(base).get('/portal/api/list?path=/').set('Cookie', `${cookie}=pw-token`).expect(403);
    });
  });
});
