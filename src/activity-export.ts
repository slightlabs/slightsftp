/** Filters of the activity log, and its export as CSV: the web GUI, the REST API and the desktop app share them. */
import { ServerActivity } from './types';
import { DatabaseManager } from './database';
import { BadRequestError } from './service-errors';

export interface ActivityFilter {
  /** words that must all occur in the user, action, path or listener name */
  text?: string;
  /** part of the username / of the action, in any case */
  user?: string;
  action?: string;
  /** from this moment on / up to and including this one (ISO times) */
  from?: string;
  to?: string;
  /** only what failed or was refused */
  failed?: boolean;
}

/**
 * A moment: a time (ISO 8601), or a date, which is that whole day in the
 * server's time zone.
 */
function moment(value: unknown, end: boolean): string | undefined {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const date = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]), ...(end ? [23, 59, 59, 999] as const : [0, 0, 0, 0] as const)) : new Date(text);
  if (Number.isNaN(date.getTime()) || (!day && !/^\d{4}-\d{2}-\d{2}T/.test(text))) throw new BadRequestError('Enter a valid date');
  return date.toISOString();
}

/** The filter a client sent (query string, or an object over IPC). */
export function activityFilter(raw: Record<string, unknown> | null | undefined): ActivityFilter {
  const text = (value: unknown) => {
    const s = typeof value === 'string' ? value.trim() : '';
    if (s.length > 200) throw new BadRequestError('The filter is too long');
    return s || undefined;
  };
  return {
    text: text(raw?.text),
    user: text(raw?.user),
    action: text(raw?.action),
    from: moment(raw?.from, false),
    to: moment(raw?.to, true),
    failed: raw?.failed === true || raw?.failed === 'true' || raw?.failed === '1',
  };
}

/** The filter as `key=value` text for the log entry of an export. */
export function describeFilter(filter: ActivityFilter): string {
  const parts = Object.entries(filter).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`);
  return parts.length ? parts.join(' ') : 'everything';
}

export const CSV_HEADER = 'Timestamp,Listener,Username,Action,Path,Success,Bytes,SHA256\n';

/**
 * One CSV value. Names and paths come from whoever connects: one that starts
 * like a formula gets an apostrophe, so that a spreadsheet shows it as text.
 */
function csvValue(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

function csvLine(a: ServerActivity, listeners: Map<number, string>): string {
  const time = a.timestamp ? `${a.timestamp.replace(' ', 'T')}Z` : '';
  const listener = a.listenerId === null || a.listenerId === undefined ? 'Admin GUI' : listeners.get(a.listenerId) ?? `Listener ${a.listenerId}`;
  return `${csvValue(time)},${csvValue(listener)},${csvValue(a.username)},${csvValue(a.action)},${csvValue(a.path)},${a.success},${a.bytes ?? ''},${a.checksum ?? ''}\n`;
}

const BATCH = 1000;

/** The matching entries as CSV, newest first, in pieces: a log of any size fits in memory. */
export async function* activityCsv(db: DatabaseManager, filter: ActivityFilter): AsyncGenerator<string> {
  const listeners = new Map(db.getAllListeners().map(l => [l.id!, l.name]));
  yield CSV_HEADER;
  let before: number | undefined;
  for (;;) {
    const batch = db.findActivities(filter, BATCH, before);
    if (batch.length) yield batch.map(a => csvLine(a, listeners)).join('');
    if (batch.length < BATCH) return;
    before = batch[batch.length - 1].id;
    await new Promise(resolve => setImmediate(resolve)); // let transfers go on
  }
}
