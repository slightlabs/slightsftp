/**
 * review-fixes-services.test.ts — background services, regression tests for
 * the findings of the December 2026 full code review (v1.18.0): a refused
 * restore, clearing the log by date, alert emails, syslog after a change of
 * server, and Let's Encrypt after a change of directory.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { AddressInfo } from 'net';
import { DatabaseManager } from '../database';
import { createBackup, restoreBackup } from '../backup';
import { EmailNotifier, SMTP_PASSWORD_SETTING, SMTP_SETTING } from '../email-notify';
import { SyslogForwarder, saveSyslogSettings } from '../syslog';
import { ACME_CERT_FILE, ACME_KEY_FILE, ACME_STATUS_SETTING, AcmeManager, directoryUrl, saveAcmeSettings } from '../acme';
import { setCertificateDir } from '../tls';
import { makeTempDir, removeDir, waitFor } from './helpers/test-env';

let dir: string;
let db: DatabaseManager;
const event = (action: string, p = '/f', success = true) => ({ listenerId: null, username: 'u', action, path: p, success });

beforeEach(async () => {
  dir = makeTempDir('review-services');
  setCertificateDir(dir);
  db = new DatabaseManager(path.join(dir, 'config.db'));
  await db.init();
});
afterEach(() => {
  jest.useRealTimers();
  db.close();
  removeDir(dir);
});

describe('restoring a backup', () => {
  const otherServer = async (change?: (d: DatabaseManager) => void) => {
    const folder = path.join(dir, 'other');
    fs.mkdirSync(folder);
    const other = new DatabaseManager(path.join(folder, 'config.db'));
    await other.init();
    other.setSetting(SMTP_PASSWORD_SETTING, 'from-backup');
    change?.(other);
    const bundle = createBackup(other, '9.9.9');
    other.close();
    return bundle;
  };

  test.each([
    ['from a newer version', (d: DatabaseManager) => (d as any).db.run('PRAGMA user_version = 99'), /newer version/],
    ['that is damaged', null, /not a SLightSFTP configuration backup/],
  ])('%s changes nothing: saved secrets stay readable', async (_name, change, message) => {
    db.setSetting(SMTP_PASSWORD_SETTING, 'hunter2');
    const key = fs.readFileSync(path.join(dir, 'secret.key'), 'utf8');
    const bundle = await otherServer(change ?? undefined);
    if (!change) bundle.database = Buffer.from('garbage').toString('base64');
    await expect(restoreBackup(db, bundle)).rejects.toThrow(message);
    expect(fs.readFileSync(path.join(dir, 'secret.key'), 'utf8')).toBe(key);
    expect(db.getSetting(SMTP_PASSWORD_SETTING)).toBe('hunter2');
    expect(fs.readdirSync(dir).filter(n => n.endsWith('.new'))).toEqual([]);
  });

  test('that is accepted brings its own key', async () => {
    await restoreBackup(db, await otherServer());
    expect(db.getSetting(SMTP_PASSWORD_SETTING)).toBe('from-backup');
    db.close();
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    expect(db.getSetting(SMTP_PASSWORD_SETTING)).toBe('from-backup');
  });

  test('when the key file cannot be replaced, the server carries on with the old one', async () => {
    db.setSetting(SMTP_PASSWORD_SETTING, 'hunter2');
    const bundle = await otherServer();
    await expect(db.restoreFrom(Buffer.from(bundle.database, 'base64'), () => { throw new Error('locked'); })).rejects.toThrow('locked');
    expect(fs.readdirSync(dir).filter(n => n.endsWith('.previous'))).toEqual([]);
    expect(db.getSetting(SMTP_PASSWORD_SETTING)).toBe('hunter2');
  });
});

describe('clearing the activity log by date', () => {
  const at = (timestamp: string) => (db as any).db.run('INSERT INTO server_activities (username, action, path, timestamp, success) VALUES (?, ?, ?, ?, 1)', ['u', 'A', '/', timestamp]);

  test('keeps later entries of the same day', () => {
    for (const t of ['2026-12-09 23:00:00', '2026-12-10 07:59:59', '2026-12-10 08:00:00', '2026-12-10 20:00:00']) at(t);
    expect(db.clearActivitiesByDate('2026-12-10T08:00:00.000Z')).toBe(2);
    expect(db.clearActivitiesByDate('2026-12-10 08:00:01')).toBe(1);
    expect(db.clearActivitiesByDate('2026-12-10T22:00:00+05:30')).toBe(0);
    expect(() => db.clearActivitiesByDate('yesterday')).toThrow(/valid date/);
    expect(db.getActivityCount()).toBe(1);
  });

  test('retention removes entries once they are past it, not a day early', () => {
    db.setSetting('logRetentionDays', '10');
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
    at(hoursAgo(240 - 2));
    at(hoursAgo(240 + 2));
    expect(db.getOldLogsStats(10)).toBe(1);
    expect(db.cleanupOldActivities()).toBe(1);
  });
});

describe('alert emails', () => {
  const setup = (batchSeconds: number, send: () => Promise<unknown>) => {
    db.setSetting(SMTP_SETTING, JSON.stringify({ enabled: true, host: 'x', from: 'a@example.com', to: ['b@example.com'], events: ['alert', 'upload'], batchSeconds }));
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const sent: string[] = [];
    const notifier = new EmailNotifier(db, { transport: () => ({ sendMail: async m => { await send(); sent.push(m.subject); } }) });
    return { notifier, sent };
  };

  test('an alert does not wait for the batch of an earlier event', async () => {
    const { notifier, sent } = setup(3600, async () => undefined);
    db.logActivity(event('UPLOAD'));
    await jest.advanceTimersByTimeAsync(5_000);
    db.logActivity(event('IP_BANNED', '1.2.3.4', false));
    await jest.advanceTimersByTimeAsync(9_000);
    expect(sent).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(sent).toEqual([expect.stringContaining('1 alert, 1 upload')]);
    await notifier.stop();
  });

  test('a failed send is tried again with everything in it, and logged once', async () => {
    let down = true;
    let tries = 0;
    const { notifier, sent } = setup(0, async () => { tries++; if (down) throw new Error('refused'); });
    db.logActivity(event('IP_BANNED', '1.2.3.4', false));
    await jest.advanceTimersByTimeAsync(1_000);
    db.logActivity(event('BACKUP_SCHEDULED_FAILED', '/b', false)); // does not trigger another try at once
    await jest.advanceTimersByTimeAsync(30_000);
    expect(tries).toBe(1);
    await jest.advanceTimersByTimeAsync(31_000);
    expect(tries).toBe(2);
    down = false;
    await jest.advanceTimersByTimeAsync(121_000);
    expect(sent).toEqual([expect.stringContaining('2 alerts')]);
    (db as any).flushActivities();
    expect(db.getRecentActivities().filter(a => a.action === 'EMAIL_FAILED')).toHaveLength(1);
    await notifier.stop();
  });

  test('events are given up after a day', async () => {
    const { notifier } = setup(0, async () => { throw new Error('refused'); });
    db.logActivity(event('IP_BANNED', '1.2.3.4', false));
    await jest.advanceTimersByTimeAsync(25 * 3600_000);
    expect((notifier as any).queue).toHaveLength(0);
    await notifier.stop();
  });
});

test('syslog over TCP follows a change of server', async () => {
  const got: Record<string, string> = { a: '', b: '' };
  const listen = (name: string) => new Promise<net.Server>(resolve => {
    const s = net.createServer(c => c.on('data', d => { got[name] += d; })).listen(0, '127.0.0.1', () => resolve(s));
  });
  const [a, b] = [await listen('a'), await listen('b')];
  saveSyslogSettings(db, { enabled: true, host: '127.0.0.1', port: (a.address() as AddressInfo).port, protocol: 'tcp' });
  const forwarder = new SyslogForwarder(db);
  try {
    db.logActivity(event('FIRST'));
    await waitFor(() => got.a.includes('FIRST'));
    saveSyslogSettings(db, { port: (b.address() as AddressInfo).port });
    db.logActivity(event('SECOND'));
    await waitFor(() => got.b.includes('SECOND'));
    db.logActivity(event('THIRD'));
    await waitFor(() => got.b.includes('THIRD'));
    expect(got.a).not.toMatch(/SECOND|THIRD/);
  } finally {
    forwarder.stop();
    a.close();
    b.close();
  }
});

describe('Let\'s Encrypt: another directory needs a new certificate', () => {
  const x509 = require('@peculiar/x509');
  const certificate = async (issuer: string) => {
    x509.cryptoProvider.set(crypto.webcrypto);
    const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
    const keys = await crypto.webcrypto.subtle.generateKey(alg, true, ['sign', 'verify']);
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: '01', name: issuer, notBefore: new Date(), notAfter: new Date(Date.now() + 80 * 86_400_000), keys, signingAlgorithm: alg,
      extensions: [new x509.SubjectAlternativeNameExtension([{ type: 'dns', value: 'sftp.example.com' }])],
    });
    fs.writeFileSync(path.join(dir, ACME_CERT_FILE), cert.toString('pem'));
    fs.writeFileSync(path.join(dir, ACME_KEY_FILE), 'key');
  };

  test('recorded with the certificate, or read from a staging certificate without a record', async () => {
    const manager = new AcmeManager(db);
    const use = (directory: string) => saveAcmeSettings(db, { enabled: true, agreeTos: true, domains: ['sftp.example.com'], directory });
    await certificate('CN=(STAGING) Pretend CA');
    use('staging');
    expect(manager.isDue()).toBe(false);
    use('production');
    expect(manager.isDue()).toBe(true);
    await certificate('CN=E5');
    expect(manager.isDue()).toBe(false); // from before the CA was recorded
    db.setSetting(ACME_STATUS_SETTING, JSON.stringify({ state: 'valid', directory: directoryUrl({ directory: 'production' }) }));
    expect(manager.isDue()).toBe(false);
    use('https://ca.example.com/directory');
    expect(manager.isDue()).toBe(true);
  });
});
