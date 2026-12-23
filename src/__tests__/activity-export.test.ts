/** activity-export.test.ts — filters of the activity log and its CSV export. */
import * as path from 'path';
import request from 'supertest';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { WebServer } from '../web-server';
import { activityCsv, activityFilter, describeFilter } from '../activity-export';
import { getFreePort, makeTempDir, removeDir } from './helpers/test-env';

const PW = 'Log-Pass-123';

describe('activity log filters and export', () => {
  let dir: string;
  let db: DatabaseManager;
  let web: WebServer;
  let admin: ReturnType<typeof request.agent>;
  const at = (id: number, time: string) => (db as unknown as { db: { run(sql: string, p: unknown[]): void } }).db.run('UPDATE server_activities SET timestamp = ? WHERE id = ?', [time, id]);
  const paths = (query: string) => admin.get(`/api/activity?${query}`).expect(200).then(r => r.body.map((a: { path: string }) => a.path));

  beforeAll(async () => {
    dir = makeTempDir('activity');
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    const listener = db.createListener({ name: 'Partners', protocol: 'SFTP', bindingIp: '127.0.0.1', port: 2299, enabled: false });
    const log = (username: string, action: string, p: string, success = true, listenerId: number | null = null, extra = {}) => db.logActivity({ listenerId, username, action, path: p, success, ...extra });
    log('anna', 'UPLOAD', '/one.txt', true, listener, { bytes: 12, checksum: 'ab'.repeat(32) });
    log('anna', 'DOWNLOAD', '/50%_off.txt', true, listener);
    log('Annabel', 'UPLOAD_DENIED', '/two.txt', false, listener);
    log('bert', 'UPLOAD', '/say "hi", now.txt', true, 999);
    log('=cmd()|x', 'LOGIN_FAILED', '/', false);
    db.getActivityCount();
    ['2026-01-01 10:00:00', '2026-01-02 10:00:00', '2026-01-03 10:00:00', '2026-01-04 10:00:00', '2026-01-05 10:00:00'].forEach((t, i) => at(i + 1, t));
    db.createUser({ username: 'admin', password: PW, passwordEnabled: true, guiEnabled: true });
    db.createUser({ username: 'viewer', password: PW, passwordEnabled: true, guiEnabled: true, guiRole: 'viewer' });
    const port = await getFreePort();
    web = new WebServer(db, new ServerManager(db), port);
    await web.start();
    admin = request.agent(`http://127.0.0.1:${port}`);
    await admin.post('/api/login').send({ username: 'admin', password: PW }).expect(200);
  });
  afterAll(async () => { await web.stop(); db.close(); removeDir(dir); });

  test('user, action, dates, failures and words, alone and together', async () => {
    expect(await paths('user=anna')).toEqual(['/two.txt', '/50%_off.txt', '/one.txt']);
    expect(await paths('user=anna&action=upload')).toEqual(['/two.txt', '/one.txt']);
    expect(await paths('user=anna&failed=true')).toEqual(['/two.txt']);
    expect(await paths('from=2026-01-02T10:00:00Z&to=2026-01-03T10:00:00Z')).toEqual(['/two.txt', '/50%_off.txt']);
    expect(await paths('text=partners%20UPLOAD')).toEqual(['/two.txt', '/one.txt']); // the listener's name counts
    expect(await paths('text=50%25_')).toEqual(['/50%_off.txt']); // not wildcards
    expect(await paths('text=_ne')).toEqual([]);
    expect(await paths(`user=${encodeURIComponent("' OR 1=1 --")}`)).toEqual([]);
    expect(await paths('user=anna&limit=1')).toEqual(['/two.txt']);
  });

  test('a date alone is that whole day here; other text is refused', async () => {
    const day = activityFilter({ from: '2026-01-02', to: '2026-01-02' });
    expect(Date.parse(day.to!) - Date.parse(day.from!)).toBe(24 * 3600_000 - 1);
    expect(new Date(day.from!).getHours()).toBe(0);
    for (const bad of ['yesterday', '2026-01-02Tnoon', '01/02/2026']) expect(() => activityFilter({ from: bad })).toThrow('Enter a valid date');
    expect(() => activityFilter({ user: 'x'.repeat(201) })).toThrow('too long');
    await admin.get('/api/activity?from=soon').expect(400);
    await admin.get('/api/activity/export?from=soon').expect(400);
    expect(describeFilter(activityFilter({ user: 'anna', failed: '1' }))).toBe('user=anna failed=true');
    expect(describeFilter(activityFilter(undefined))).toBe('everything');
  });

  test('CSV: every column, quoted, with formulas defused; the export is logged', async () => {
    const res = await admin.get('/api/activity/export?to=2026-01-31').expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="activity-log-\d{4}-\d\d-\d\d\.csv"/);
    expect(res.text.split('\n')).toEqual([
      'Timestamp,Listener,Username,Action,Path,Success,Bytes,SHA256',
      `"2026-01-05T10:00:00Z","Admin GUI","'=cmd()|x","LOGIN_FAILED","/",false,,`,
      '"2026-01-04T10:00:00Z","Listener 999","bert","UPLOAD","/say ""hi"", now.txt",true,,',
      '"2026-01-03T10:00:00Z","Partners","Annabel","UPLOAD_DENIED","/two.txt",false,,',
      '"2026-01-02T10:00:00Z","Partners","anna","DOWNLOAD","/50%_off.txt",true,,',
      `"2026-01-01T10:00:00Z","Partners","anna","UPLOAD","/one.txt",true,12,${'ab'.repeat(32)}`,
      '',
    ]);
    expect(db.getRecentActivities(undefined, 3).map(a => a.action)).toContain('WEB_ACTIVITY_LOG_EXPORTED');
  });

  test('read-only users may export; without a sign-in nobody does', async () => {
    const base = admin.get('/').url.replace(/\/$/, '');
    await request(base).get('/api/activity/export').expect(401);
    const viewer = request.agent(base);
    await viewer.post('/api/login').send({ username: 'viewer', password: PW }).expect(200);
    await viewer.get('/api/activity/export?user=bert').expect(200);
  });

  test('a log longer than one batch comes out whole, in order, without repeats', async () => {
    for (let i = 0; i < 2500; i++) db.logActivity({ listenerId: null, username: 'many', action: 'LIST', path: `/${i}`, success: true });
    let csv = '';
    for await (const part of activityCsv(db, { user: 'many' })) csv += part;
    expect(csv.trim().split('\n').slice(1).map(l => Number(/"\/(\d+)"/.exec(l)![1]))).toEqual(Array.from({ length: 2500 }, (_, i) => 2499 - i));
  });
});
