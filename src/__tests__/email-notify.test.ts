/**
 * Email notifications (email-notify.ts): settings and the encrypted password,
 * which activity becomes an email, batching, the message text, and delivery
 * through the real nodemailer transport to a local SMTP server (STARTTLS,
 * implicit TLS, authentication, failures).
 */
import * as path from 'path';
import { DatabaseManager } from '../database';
import {
  EmailNotifier, SMTP_PASSWORD_SETTING, SMTP_SETTING, composeMessage, emailEventOf, publicSmtpSettings, readSmtpSettings, saveSmtpSettings,
} from '../email-notify';
import { generateSelfSigned } from '../tls';
import { publicSettings } from '../settings-policy';
import { startFakeSmtp, FakeSmtp } from './helpers/fake-smtp';
import { makeTempDir, removeDir, waitFor } from './helpers/test-env';

jest.setTimeout(30000);

const activity = (action: string, extra: Record<string, unknown> = {}) =>
  ({ listenerId: 1, username: 'alice', action, path: '/incoming/report.pdf', success: true, timestamp: '2026-12-05 10:00:00', ...extra }) as any;

describe('settings', () => {
  let dir: string;
  let db: DatabaseManager;
  beforeEach(async () => {
    dir = makeTempDir('smtp');
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
  });
  afterEach(() => { db.close(); removeDir(dir); });

  test('defaults: off, STARTTLS on 587, alerts only, one email a minute', () => {
    expect(readSmtpSettings(db)).toMatchObject({ enabled: false, port: 587, security: 'starttls', verifyTls: true, events: ['alert'], batchSeconds: 60 });
  });

  test('the password is stored encrypted and never shown', () => {
    saveSmtpSettings(db, { host: 'smtp.example.com', username: 'files@example.com', password: 'Smtp-Secret-1' });
    expect(db.getSetting(SMTP_PASSWORD_SETTING)).toBe('Smtp-Secret-1');
    const raw = (db as any).db.exec("SELECT value FROM settings WHERE key = 'smtpPassword'")[0].values[0][0];
    expect(raw).not.toContain('Smtp-Secret-1');
    expect(publicSmtpSettings(db)).toMatchObject({ hasPassword: true });
    expect(JSON.stringify(publicSmtpSettings(db))).not.toContain('Smtp-Secret-1');
    expect(publicSettings(db.getAllSettings())[SMTP_PASSWORD_SETTING]).toBeUndefined();
    expect(db.getSetting(SMTP_SETTING)).not.toContain('Smtp-Secret-1');
    saveSmtpSettings(db, { port: 465 }); // no password given: kept
    expect(publicSmtpSettings(db).hasPassword).toBe(true);
    saveSmtpSettings(db, { password: '' }); // removed
    expect(publicSmtpSettings(db).hasPassword).toBe(false);
  });

  test('validated', () => {
    const s = saveSmtpSettings(db, { to: 'a@example.com; b@example.com, a@example.com' as any, from: 'SLightSFTP <files@example.com>' });
    expect(s.to).toEqual(['a@example.com', 'b@example.com']);
    const bad: Array<[any, RegExp]> = [
      [{ host: 'smtp.example.com\r\nRCPT TO:<x@evil>' }, /Line breaks|host name/],
      [{ from: 'not an address' }, /From/],
      [{ from: 'a@example.com\r\nBcc: x@evil.example' }, /Line breaks/],
      [{ to: ['ok@example.com', 'nope'] }, /"nope" is not an email address/],
      [{ to: [`${'a'.repeat(250)}@example.com`] }, /is not an email address/], // longer than 254 characters
      [{ port: 0 }, /port/],
      [{ security: 'ssl' }, /starttls/],
      [{ events: ['upload', 'everything'] }, /Unknown event/],
      [{ batchSeconds: -1 }, /0 to 86400/],
      [{ enabled: true, host: '' }, /SMTP server/],
    ];
    for (const [input, message] of bad) expect(() => saveSmtpSettings(db, input)).toThrow(message);
  });

  test('a huge pasted address is refused at once, not after seconds of pattern matching', () => {
    const huge = 'a@' + 'a.'.repeat(50_000) + '@'; // made the old pattern backtrack for seconds
    const started = Date.now();
    expect(() => saveSmtpSettings(db, { to: [huge] })).toThrow(/is not an email address/);
    expect(() => saveSmtpSettings(db, { from: huge })).toThrow(/too long/); // From was already length-capped
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('which activity becomes an email, and the message', () => {
  test('alerts and file events', () => {
    expect(emailEventOf(activity('LISTENER_START_FAILED', { success: false }))).toBe('alert');
    expect(emailEventOf(activity('BACKUP_SCHEDULED_FAILED', { success: false }))).toBe('alert');
    expect(emailEventOf(activity('CERTIFICATE_FAILED', { success: false }))).toBe('alert');
    expect(emailEventOf(activity('IP_BANNED'))).toBe('alert');
    expect(emailEventOf(activity('AUTOMATION_FAILED (Archive: Storage quota exceeded)', { success: false }))).toBe('alert');
    expect(emailEventOf(activity('AUTOMATION_MOVED'))).toBeNull();
    expect(emailEventOf(activity('UPLOAD'))).toBe('upload');
    expect(emailEventOf(activity('WEBDAV_UPLOAD'))).toBe('upload');
    expect(emailEventOf(activity('PORTAL_LOGIN_FAILED', { success: false }))).toBe('login_failed');
    expect(emailEventOf(activity('LIST'))).toBeNull();
  });

  test('one email for many events, alerts first, long lists cut short', () => {
    const items = [
      ...Array.from({ length: 5 }, (_, i) => ({ event: 'upload' as const, activity: activity('UPLOAD', { path: `/in/${i}.csv`, bytes: 100 }) })),
      { event: 'alert' as const, activity: activity('LISTENER_START_FAILED', { username: 'system', path: 'Office SFTP: port 22 in use', success: false }) },
    ];
    const { subject, text } = composeMessage(items, 'files01', 3);
    expect(subject).toBe('[SLightSFTP files01] 1 alert, 5 uploads');
    const lines = text.split('\n');
    expect(lines[2]).toContain('Office SFTP: port 22 in use');
    expect(lines[2]).toContain('LISTENER_START_FAILED');
    expect(text).toContain('/in/0.csv (100 bytes)');
    expect(text).toContain('… and 3 more');
    expect(composeMessage([{ event: 'upload', activity: activity('UPLOAD') }], 'files01').subject).toBe('[SLightSFTP files01] Upload: /incoming/report.pdf');
  });
});

describe('delivery', () => {
  let dir: string;
  let db: DatabaseManager;
  let smtp: FakeSmtp;
  let certs: { key: string; cert: string };
  beforeAll(async () => { certs = await generateSelfSigned(['localhost']); });
  beforeEach(async () => {
    dir = makeTempDir('smtp-send');
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
  });
  afterEach(async () => { await smtp?.close(); db.close(); removeDir(dir); });

  const configure = (extra: Record<string, unknown> = {}) => saveSmtpSettings(db, {
    enabled: true, host: '127.0.0.1', port: smtp.port, security: 'starttls', verifyTls: false, username: 'mailer', password: 'Mail-Pass-1',
    from: 'SLightSFTP <files@example.com>', to: ['ops@example.com', 'boss@example.com'], events: ['alert', 'upload'], batchSeconds: 0, ...extra,
  } as any);

  test('STARTTLS with authentication: events are batched into one message', async () => {
    smtp = await startFakeSmtp({ ...certs, user: 'mailer', pass: 'Mail-Pass-1' });
    configure({ batchSeconds: 1 });
    const notifier = new EmailNotifier(db, { serverName: 'files01' });
    try {
      db.logActivity(activity('UPLOAD', { path: '/incoming/a.csv' }));
      db.logActivity(activity('UPLOAD', { path: '/incoming/b.csv' }));
      db.logActivity(activity('DOWNLOAD')); // not chosen
      db.logActivity(activity('LIST'));     // never an email
      await waitFor(() => smtp.messages.length === 1, 10000);
      const [m] = smtp.messages;
      expect(m).toMatchObject({ from: 'files@example.com', to: ['ops@example.com', 'boss@example.com'], user: 'mailer', secure: true });
      expect(m.data).toContain('Subject: [SLightSFTP files01] 2 uploads');
      expect(m.data).toContain('/incoming/a.csv');
      expect(m.data).toContain('/incoming/b.csv');
      expect(m.data).not.toContain('report.pdf');
      await waitFor(() => db.getSetting('smtpLastResult') !== undefined, 5000); // recorded once the server's answer is back
      expect(db.getSetting('smtpLastResult')).toMatch(/^ok .*: 2 events$/);
    } finally {
      await notifier.stop();
    }
  });

  test.each([
    ['me@example.com <files@example.com>', 'From: "me@example.com" <files@example.com>'],
    ['ACME @ home <files@example.com>', 'From: "ACME @ home" <files@example.com>'],
    ['"Foo, Inc" <files@example.com>', 'From: "Foo, Inc" <files@example.com>'],
    ['SLightSFTP <files@example.com>', 'From: SLightSFTP <files@example.com>'],
    ['<files@example.com>', 'From: files@example.com'],
    ['files@example.com', 'From: files@example.com'],
  ])('a saved sender %s is accepted and sent as it was', async (from, header) => {
    smtp = await startFakeSmtp({ ...certs, user: 'mailer', pass: 'Mail-Pass-1' });
    configure({ from });
    const notifier = new EmailNotifier(db);
    try {
      await notifier.test();
      expect(smtp.messages[0].from).toBe('files@example.com');
      expect(smtp.messages[0].data.split('\r\n')).toContain(header);
    } finally {
      await notifier.stop();
    }
  });

  test('implicit TLS (port 465 style); user and path filters; alerts are never filtered', async () => {
    smtp = await startFakeSmtp({ ...certs, implicitTls: true, user: 'mailer', pass: 'Mail-Pass-1' });
    configure({ security: 'tls', usernameFilter: 'bob', pathPrefix: '/incoming' });
    const notifier = new EmailNotifier(db);
    try {
      db.logActivity(activity('UPLOAD'));                                   // alice: filtered out
      db.logActivity(activity('UPLOAD', { username: 'bob', path: '/elsewhere/x' })); // outside the folder
      db.logActivity(activity('UPLOAD', { username: 'bob', path: '/incoming/ok.txt' }));
      db.logActivity(activity('IP_BANNED', { username: 'system', path: '203.0.113.9' }));
      await notifier.flush();
      await waitFor(() => smtp.messages.length >= 1, 10000);
      const all = smtp.messages.map(m => m.data).join('\n');
      expect(all).toContain('/incoming/ok.txt');
      expect(all).toContain('203.0.113.9');
      expect(all).not.toContain('report.pdf');
      expect(all).not.toContain('/elsewhere/x');
      expect(smtp.messages[0].secure).toBe(true);
    } finally {
      await notifier.stop();
    }
  });

  test('send test email: the form\'s unsaved values with the saved password; errors say why', async () => {
    smtp = await startFakeSmtp({ ...certs, user: 'mailer', pass: 'Mail-Pass-1' });
    configure({ enabled: false, to: ['old@example.com'] });
    const notifier = new EmailNotifier(db);
    try {
      await notifier.test({ host: '127.0.0.1', port: smtp.port, to: ['new@example.com'] as any });
      expect(smtp.messages[0].to).toEqual(['new@example.com']);
      expect(smtp.messages[0].data).toMatch(/Subject: \[SLightSFTP .*\] Test message/);
      await expect(notifier.test({ password: 'wrong' })).rejects.toThrow(/535|[Aa]uthentication/);
      await expect(notifier.test({ host: '' })).rejects.toThrow(/Enter the SMTP server/);
    } finally {
      await notifier.stop();
    }
  });

  test('STARTTLS required but not offered, or a bad certificate when verifying: refused', async () => {
    smtp = await startFakeSmtp({ user: 'mailer', pass: 'Mail-Pass-1' }); // no certificate: no STARTTLS
    configure({ enabled: false });
    const notifier = new EmailNotifier(db);
    try {
      await expect(notifier.test({})).rejects.toThrow(/STARTTLS|TLS/i);
      expect(smtp.messages).toHaveLength(0);
    } finally {
      await notifier.stop();
    }
    await smtp.close();
    smtp = await startFakeSmtp({ ...certs, user: 'mailer', pass: 'Mail-Pass-1' });
    saveSmtpSettings(db, { port: smtp.port, verifyTls: true });
    const verifying = new EmailNotifier(db);
    try {
      await expect(verifying.test({})).rejects.toThrow(/certificate/i);
    } finally {
      await verifying.stop();
    }
  });

  test('a failed delivery is logged (once) and recorded for the GUI', async () => {
    smtp = await startFakeSmtp({ ...certs, user: 'mailer', pass: 'Mail-Pass-1', rejectRcpt: true });
    configure();
    const notifier = new EmailNotifier(db);
    try {
      db.logActivity(activity('LISTENER_START_FAILED', { success: false }));
      await notifier.flush();
      expect(db.getSetting('smtpLastResult')).toMatch(/^failed .*550/);
      const failures = db.getRecentActivities(undefined, 20).filter((a: any) => a.action === 'EMAIL_FAILED');
      expect(failures).toHaveLength(1); // and the failure itself does not trigger another email
    } finally {
      await notifier.stop();
    }
  });

  test('off: nothing is sent', async () => {
    smtp = await startFakeSmtp({ ...certs });
    configure({ enabled: false });
    const notifier = new EmailNotifier(db);
    db.logActivity(activity('IP_BANNED'));
    await notifier.flush();
    await notifier.stop();
    expect(smtp.messages).toHaveLength(0);
  });
});
