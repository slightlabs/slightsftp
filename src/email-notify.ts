/**
 * Email notifications over SMTP: file events (the same ones webhooks get) and
 * alerts that need an administrator (a listener that cannot start, a failed
 * scheduled backup or certificate renewal, an address banned for failed
 * sign-ins).
 *
 * Events are collected for a short while and sent as one message, so a folder
 * of 500 uploads is one email, not 500. The SMTP password is stored encrypted
 * like the other secrets (smtpPassword in SECRET_SETTINGS).
 */
import * as os from 'os';
import nodemailer from 'nodemailer';
import { DatabaseManager } from './database';
import { ServerActivity, WebhookEvent } from './types';
import { classifyActivity } from './webhooks';
import logger from './logger';
import { errorMessage } from './service-errors';

export const SMTP_SETTING = 'smtp';
export const SMTP_PASSWORD_SETTING = 'smtpPassword';

export type EmailEvent = WebhookEvent | 'alert';
export const EMAIL_EVENTS: EmailEvent[] = ['alert', 'upload', 'download', 'delete', 'login', 'login_failed', 'share'];

/** Activity that needs an administrator's attention. */
const ALERT_ACTIONS = /^(LISTENER_START_FAILED|BACKUP_SCHEDULED_FAILED|CERTIFICATE_FAILED|IP_BANNED|AUTOMATION_FAILED)$/;

export interface SmtpSettings {
  enabled: boolean;
  host: string;
  port: number;
  /** "starttls": upgrade a plain connection (port 587); "tls": TLS from the start (465); "none": unencrypted (local relays only) */
  security: 'starttls' | 'tls' | 'none';
  /** verify the server's certificate */
  verifyTls: boolean;
  username: string;
  from: string;
  to: string[];
  events: EmailEvent[];
  /** only events for this user (empty: everyone) */
  usernameFilter: string;
  /** only paths under this folder (empty: everywhere) */
  pathPrefix: string;
  /** collect events this long before sending one message */
  batchSeconds: number;
}

export const SMTP_DEFAULTS: SmtpSettings = {
  enabled: false, host: '', port: 587, security: 'starttls', verifyTls: true, username: '', from: '', to: [],
  events: ['alert'], usernameFilter: '', pathPrefix: '', batchSeconds: 60,
};

const EMAIL_PATTERN = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
/** An email address (at most 254 characters, RFC 5321; checked first so the pattern never sees long input). */
const EMAIL = { test: (s: string): boolean => s.length <= 254 && EMAIL_PATTERN.test(s) };

export function readSmtpSettings(db: DatabaseManager): SmtpSettings {
  try {
    const raw = db.getSetting(SMTP_SETTING);
    return raw ? { ...SMTP_DEFAULTS, ...JSON.parse(raw) } : { ...SMTP_DEFAULTS };
  } catch {
    return { ...SMTP_DEFAULTS };
  }
}

/** What clients see: never the password, only whether one is saved. */
export function publicSmtpSettings(db: DatabaseManager): SmtpSettings & { hasPassword: boolean } {
  return { ...readSmtpSettings(db), hasPassword: !!db.getSetting(SMTP_PASSWORD_SETTING) };
}

/**
 * Validate and store. `password`: a new one replaces the saved one, "" removes
 * it, undefined keeps it.
 */
export function saveSmtpSettings(db: DatabaseManager, input: Partial<SmtpSettings> & { password?: string }): SmtpSettings & { hasPassword: boolean } {
  const next = cleanSmtpSettings(readSmtpSettings(db), input);
  db.setSetting(SMTP_SETTING, JSON.stringify(next));
  // an empty value means "no password" (getSetting returns '' for it)
  if (input.password !== undefined) db.setSetting(SMTP_PASSWORD_SETTING, String(input.password));
  return publicSmtpSettings(db);
}

/** `current` with the changes in `input`, validated (throws with a message for the form). */
export function cleanSmtpSettings(current: SmtpSettings, input: Partial<SmtpSettings>): SmtpSettings {
  const next: SmtpSettings = { ...current };
  const text = (v: unknown, max = 255) => {
    const s = String(v ?? '').trim();
    if (s.length > max) throw new Error('Value is too long');
    if (/[\r\n]/.test(s)) throw new Error('Line breaks are not allowed');
    return s;
  };
  if (input.enabled !== undefined) next.enabled = input.enabled === true;
  if (input.host !== undefined) {
    next.host = text(input.host);
    if (next.host && !/^[a-zA-Z0-9.\-:[\]]+$/.test(next.host)) throw new Error('The SMTP server must be a host name or address');
  }
  if (input.port !== undefined) {
    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The SMTP port must be between 1 and 65535');
    next.port = port;
  }
  if (input.security !== undefined) {
    if (!['starttls', 'tls', 'none'].includes(String(input.security))) throw new Error('Security must be "starttls", "tls" or "none"');
    next.security = input.security;
  }
  if (input.verifyTls !== undefined) next.verifyTls = input.verifyTls !== false;
  if (input.username !== undefined) next.username = text(input.username);
  if (input.from !== undefined) {
    next.from = text(input.from);
    const address = /<([^>]+)>\s*$/.exec(next.from)?.[1] ?? next.from;
    if (next.from && !EMAIL.test(address)) throw new Error('"From" must be an email address, e.g. SLightSFTP <files@example.com>');
  }
  if (input.to !== undefined) {
    const list = (Array.isArray(input.to) ? input.to : String(input.to).split(/[\s,;]+/)).map(a => String(a).trim()).filter(Boolean);
    const bad = list.find(a => !EMAIL.test(a));
    if (bad) throw new Error(`"${bad}" is not an email address`);
    if (list.length > 20) throw new Error('At most 20 recipients');
    next.to = [...new Set(list)];
  }
  if (input.events !== undefined) {
    const events = (Array.isArray(input.events) ? input.events : []).map(String);
    const bad = events.find(e => !(EMAIL_EVENTS as string[]).includes(e));
    if (bad) throw new Error(`Unknown event: ${bad}`);
    next.events = [...new Set(events)] as EmailEvent[];
  }
  if (input.usernameFilter !== undefined) next.usernameFilter = text(input.usernameFilter);
  if (input.pathPrefix !== undefined) next.pathPrefix = text(input.pathPrefix, 1024);
  if (input.batchSeconds !== undefined) {
    const n = Number(input.batchSeconds);
    if (!Number.isInteger(n) || n < 0 || n > 86_400) throw new Error('Collect events for 0 to 86400 seconds');
    next.batchSeconds = n;
  }
  if (next.enabled) {
    if (!next.host) throw new Error('Enter the SMTP server');
    if (!next.from) throw new Error('Enter the "From" address');
    if (!next.to.length) throw new Error('Enter at least one recipient');
    if (!next.events.length) throw new Error('Choose at least one event');
  }
  return next;
}

/** Which email event an activity is, if any. */
export function emailEventOf(activity: Pick<ServerActivity, 'action' | 'success'>): EmailEvent | null {
  const word = (activity.action || '').split(/[\s(]/)[0];
  if (ALERT_ACTIONS.test(word)) return 'alert';
  return classifyActivity(activity);
}

function matches(settings: SmtpSettings, event: EmailEvent, activity: ServerActivity): boolean {
  if (!settings.events.includes(event)) return false;
  if (event === 'alert') return true; // alerts are never filtered away
  if (settings.usernameFilter && activity.username !== settings.usernameFilter) return false;
  if (settings.pathPrefix) {
    const prefix = settings.pathPrefix.replace(/\/+$/, '');
    if (activity.path !== prefix && !activity.path.startsWith(`${prefix}/`)) return false;
  }
  return true;
}

const LABELS: Record<EmailEvent, string> = {
  alert: 'Alert', upload: 'Upload', download: 'Download', delete: 'Delete', login: 'Sign-in', login_failed: 'Failed sign-in', share: 'Share link',
};

/** Subject and plain-text body for a batch of events. */
export function composeMessage(items: Array<{ event: EmailEvent; activity: ServerActivity }>, serverName = os.hostname(), maxLines = 200): { subject: string; text: string } {
  const alerts = items.filter(i => i.event === 'alert').length;
  const counts = new Map<EmailEvent, number>();
  for (const i of items) counts.set(i.event, (counts.get(i.event) || 0) + 1);
  const summary = [...counts].map(([e, n]) => `${n} ${LABELS[e].toLowerCase()}${n === 1 ? '' : 's'}`).join(', ');
  const others = [...counts].filter(([e]) => e !== 'alert').map(([e, n]) => `${n} ${LABELS[e].toLowerCase()}${n === 1 ? '' : 's'}`);
  const subject = alerts
    ? `[SLightSFTP ${serverName}] ${alerts === 1 && items.length === 1 ? `Alert: ${items[0].activity.action}` : [`${alerts} alert${alerts === 1 ? '' : 's'}`, ...others].join(', ')}`
    : `[SLightSFTP ${serverName}] ${items.length === 1 ? `${LABELS[items[0].event]}: ${items[0].activity.path}` : summary}`;
  const line = ({ event, activity: a }: { event: EmailEvent; activity: ServerActivity }) => {
    const when = a.timestamp ? new Date(a.timestamp.includes('T') ? a.timestamp : `${a.timestamp.replace(' ', 'T')}Z`).toISOString() : new Date().toISOString();
    const bytes = typeof a.bytes === 'number' ? ` (${a.bytes} bytes)` : '';
    return `${when}  ${LABELS[event].padEnd(14)} ${a.username}  ${a.path}${bytes}${a.success ? '' : '  [failed]'}${event === 'alert' ? `  ${a.action}` : ''}`;
  };
  // alerts first
  const sorted = [...items.filter(i => i.event === 'alert'), ...items.filter(i => i.event !== 'alert')];
  const lines = sorted.slice(0, maxLines).map(line);
  if (sorted.length > maxLines) lines.push(`… and ${sorted.length - maxLines} more (see the activity log)`);
  const text = `SLightSFTP on ${serverName}: ${summary}\n\n${lines.join('\n')}\n\n—\nSent by SLightSFTP. Change these emails in the admin GUI: Webhooks → Email notifications.\n`;
  return { subject, text };
}

/** Name and address apart: as one text, nodemailer 11 refuses names with an "@" in them ("me@example.com <files@example.com>"). */
export function senderOf(from: string): string | { name: string; address: string } {
  const open = from.lastIndexOf('<');
  if (open < 0 || !from.endsWith('>')) return from;
  const name = from.slice(0, open).trim().replace(/^"(.*)"$/, '$1').replace(/\\(.)/g, '$1');
  return { name, address: from.slice(open + 1, -1).trim() };
}

export type Transport = { sendMail(message: { from: string | { name: string; address: string }; to: string; subject: string; text: string }): Promise<unknown> };

function createTransport(settings: SmtpSettings, password: string): Transport {
  return nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.security === 'tls',
    requireTLS: settings.security === 'starttls',
    ignoreTLS: settings.security === 'none',
    auth: settings.username ? { user: settings.username, pass: password } : undefined,
    tls: { rejectUnauthorized: settings.verifyTls, minVersion: 'TLSv1.2' },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

export interface EmailNotifierOptions {
  /** for tests */
  transport?: (settings: SmtpSettings, password: string) => Transport;
  serverName?: string;
}

const MAX_QUEUE = 5000;
/** After a failed send: the first retry, the longest wait between retries, and when to give an event up. */
const RETRY_MS = 60_000;
const RETRY_MAX_MS = 15 * 60_000;
const GIVE_UP_AFTER_MS = 24 * 3600_000;

export class EmailNotifier {
  private queue: Array<{ event: EmailEvent; activity: ServerActivity }> = [];
  private timer: NodeJS.Timeout | null = null;
  /** when the timer fires */
  private dueAt = 0;
  /** failed attempts in a row: the next try waits longer each time */
  private failures = 0;
  private stopped = false;
  private sending: Promise<void> | null = null;
  private unsubscribe: () => void;

  constructor(private readonly db: DatabaseManager, private readonly options: EmailNotifierOptions = {}) {
    this.unsubscribe = db.onActivity(activity => this.handle(activity));
  }

  private transport(settings: SmtpSettings, password = this.db.getSetting(SMTP_PASSWORD_SETTING) || ''): Transport {
    return this.options.transport ? this.options.transport(settings, password) : createTransport(settings, password);
  }

  private handle(activity: ServerActivity): void {
    if (activity.action?.startsWith('EMAIL_')) return; // never about itself
    const settings = readSmtpSettings(this.db);
    if (!settings.enabled) return;
    const event = emailEventOf(activity);
    if (!event || !matches(settings, event, activity)) return;
    this.queue.push({ event, activity: { ...activity, timestamp: activity.timestamp || new Date().toISOString() } });
    if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE); // bound memory if the server is unreachable
    if (this.failures) return; // waiting to try the mail server again: goes out then
    // alerts go out within seconds (with everything waiting); file events wait for the batch window
    this.schedule((event === 'alert' ? Math.min(settings.batchSeconds, 10) : settings.batchSeconds) * 1000);
  }

  /** Send what is queued in `ms`, or sooner when that was already planned. */
  private schedule(ms: number): void {
    const dueAt = Date.now() + ms;
    if (this.stopped || (this.timer && this.dueAt <= dueAt)) return;
    if (this.timer) clearTimeout(this.timer);
    this.dueAt = dueAt;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, ms);
    this.timer.unref?.();
  }

  /** Send what is queued now (shutdown, tests). */
  async flush(): Promise<void> {
    if (this.sending) await this.sending;
    if (!this.queue.length) return;
    const items = this.queue.splice(0);
    const settings = readSmtpSettings(this.db);
    if (!settings.enabled) { this.failures = 0; return; } // turned off meanwhile
    this.sending = (async () => {
      try {
        const { subject, text } = composeMessage(items, this.options.serverName);
        await this.transport(settings).sendMail({ from: senderOf(settings.from), to: settings.to.join(', '), subject, text });
        this.failures = 0;
        this.db.setSetting('smtpLastResult', `ok ${new Date().toISOString()}: ${items.length} event${items.length === 1 ? '' : 's'}`);
      } catch (err) {
        const message = errorMessage(err);
        logger.warn(`Email notification failed: ${message}`);
        // keep the events and try again, after 1, 2, 4, ... at most 15 minutes; for a day
        const tooOld = Date.now() - GIVE_UP_AFTER_MS;
        this.queue.unshift(...items.filter(i => !(Date.parse(i.activity.timestamp || '') < tooOld)));
        if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
        const firstFailure = this.failures++ === 0;
        if (this.queue.length) this.schedule(Math.min(RETRY_MS * 2 ** (this.failures - 1), RETRY_MAX_MS));
        else this.failures = 0;
        this.db.setSetting('smtpLastResult', `failed ${new Date().toISOString()}: ${message}`);
        // logged once, not for every retry
        if (firstFailure) {
          try { this.db.logActivity({ listenerId: null, username: 'system', action: 'EMAIL_FAILED', path: message.slice(0, 500), success: false }); } catch { /* closing */ }
        }
      } finally {
        this.sending = null;
      }
    })();
    await this.sending;
  }

  /**
   * A test message with the form's (possibly unsaved) settings, and the saved
   * password unless a new one is given; throws with the server's answer.
   */
  async test(input: Partial<SmtpSettings> & { password?: string } = {}): Promise<void> {
    const settings = cleanSmtpSettings(readSmtpSettings(this.db), { ...input, enabled: false });
    if (!settings.host || !settings.from || !settings.to.length) throw new Error('Enter the SMTP server, the "From" address and a recipient first');
    const password = input.password ? String(input.password) : undefined;
    const { subject, text } = composeMessage([{ event: 'alert', activity: { listenerId: null, username: 'admin', action: 'TEST', path: 'This is a test message: email notifications work.', success: true, timestamp: new Date().toISOString() } }], this.options.serverName);
    await this.transport(settings, password).sendMail({ from: senderOf(settings.from), to: settings.to.join(', '), subject: subject.replace('Alert: TEST', 'Test message'), text });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.flush().catch(() => undefined);
  }
}
