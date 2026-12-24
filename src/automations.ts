/**
 * Automatic actions: rules an administrator sets up that move or copy files
 * once they have been uploaded, and delete or move old files on a schedule.
 *
 * Rules only ever touch files inside the folders of the user they apply to
 * (automation-files.ts) and never run programs. What they do is logged as
 * AUTOMATION_*, which no rule or webhook reacts to, so rules cannot set each
 * other off.
 */
import * as path from 'path';
import { ConflictRule, UserFile, deleteUserFile, isUnder, transferFile, userFile, userFilesBelow } from './automation-files';
import { DatabaseManager } from './database';
import logger from './logger';
import { normalizeClientPath } from './path-utils';
import { ConflictError, errorCode, errorMessage } from './service-errors';
import { Automation, ServerActivity, User } from './types';
import { classifyActivity } from './webhooks';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** An uploaded file is left alone until it has not changed for this long: clients rename it or set its time afterwards. */
export const SETTLE_MS = 10_000;
/** How long a rename is remembered for an upload that is logged only after it (its checksum took a while). */
const RENAMES_KEPT_MS = 10 * 60_000;
/** Names clients give to a file that is still arriving. */
const TEMPORARY_NAME = /\.(filepart|part|partial|tmp|temp|crdownload)$/i;
const RENAME_ACTION = /^(PORTAL_|WEBDAV_)?RENAME$/;
/** Files a preview lists by name. */
export const PREVIEW_FILES = 100;

// ── rules ────────────────────────────────────────────────────────────────

/** A rule as the GUI form or the REST API sends it (unchecked). */
export type AutomationInput = Record<string, unknown>;

/** Does a file name match "*.csv, report-??.txt"? `*` is any text, `?` any one character; case does not matter. */
export function matchesPattern(pattern: string | null | undefined, name: string): boolean {
  if (!pattern) return true;
  return pattern.split(',').some(p => globMatches(p.trim().toLowerCase(), name.toLowerCase()));
}

/** One wildcard pattern, in time proportional to pattern × name (no regular expression to overload). */
function globMatches(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let starAt = 0;
  while (n < name.length) {
    if (pattern[p] === '*') {
      star = p++;
      starAt = n;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === name[n])) {
      p++;
      n++;
    } else if (star >= 0) {
      p = star + 1;
      n = ++starAt;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

/** The part of a target folder before its first placeholder: "/archive/{year}" → "/archive". */
export function targetBase(target: string): string {
  const parts = target.split('/');
  const dynamic = parts.findIndex(part => part.includes('{'));
  return normalizeClientPath(dynamic < 0 ? target : parts.slice(0, dynamic).join('/'));
}

/** Fill in {year}, {month}, {day} (server time) and {user}. */
export function expandTarget(target: string, username: string, now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const user = username.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+$/, '_');
  return target.replace(/\{(year|month|day|user)\}/g, (_, key: string) =>
    key === 'year' ? String(now.getFullYear()) : key === 'month' ? two(now.getMonth() + 1) : key === 'day' ? two(now.getDate()) : user);
}

/** Files that a rule has already put in its target folder are not taken from there again. */
function inOwnTarget(rule: Automation, virtual: string): boolean {
  if (!rule.targetFolder) return false;
  const base = targetBase(rule.targetFolder);
  const folder = rule.folder || '/';
  return base !== folder && isUnder(base, folder) && isUnder(virtual, base);
}

/** Does the rule apply to this file of this user (its age apart)? */
export function ruleMatches(rule: Automation, username: string, virtual: string): boolean {
  if (rule.usernameFilter && rule.usernameFilter !== username) return false;
  const folder = rule.folder || '/';
  if (virtual === folder || !isUnder(virtual, folder) || inOwnTarget(rule, virtual)) return false;
  return matchesPattern(rule.filePattern, path.posix.basename(virtual));
}

/** Where the rule puts a file; subfolders below the rule's folder are kept. */
export function targetFolderFor(rule: Automation, username: string, virtual: string, now: Date): string {
  const below = path.posix.relative(rule.folder || '/', path.posix.dirname(virtual));
  return normalizeClientPath(path.posix.join(expandTarget(rule.targetFolder!, username, now), below));
}

const cleanFolder = (value: unknown, what: string): string | null => {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (text.length > 1000 || /[\0-\x1f]/.test(text)) throw new Error(`${what} is not valid`);
  if (text.replace(/\\/g, '/').split('/').includes('..')) throw new Error(`${what} must not contain ".."`);
  return normalizeClientPath(text);
};

const wholeNumber = (value: unknown, min: number, max: number, message: string): number => {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim() || NaN);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(message);
  return n;
};

/** Check a new rule, or changes to an existing one; returns the whole rule or throws an Error for the user. */
export function validateAutomation(input: AutomationInput, existing?: Automation): Automation {
  const given = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
  const raw: Record<string, unknown> = { enabled: true, onConflict: 'rename', intervalHours: 24, ...existing, ...given };

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) throw new Error('A name is required');
  if (name.length > 200) throw new Error('The name is too long');
  const trigger = raw.trigger;
  if (trigger !== 'upload' && trigger !== 'schedule') throw new Error('Choose when the rule runs: after an upload or on a schedule');
  const action = raw.action;
  if (trigger === 'upload' && action !== 'move' && action !== 'copy') throw new Error('After an upload, a file can be moved or copied');
  if (trigger === 'schedule' && action !== 'move' && action !== 'delete') throw new Error('On a schedule, old files can be moved or deleted');

  const folder = cleanFolder(raw.folder, 'The folder');
  // deleting or moving old files everywhere has to be asked for in so many words
  if (trigger === 'schedule' && !folder) throw new Error('Enter the folder to look in ("/" for all of a user\'s folders)');
  const filePattern = String(raw.filePattern ?? '').trim() || null;
  if (filePattern && filePattern.length > 200) throw new Error('The file name pattern is too long');
  if (filePattern && /[\\/]/.test(filePattern)) throw new Error('The pattern is for file names, such as *.csv; enter the folder separately');
  if (filePattern && filePattern.split(',').some(p => !p.trim())) throw new Error('The file name pattern has an empty part');

  let targetFolder: string | null = null;
  if (action !== 'delete') {
    targetFolder = cleanFolder(raw.targetFolder, 'The target folder');
    if (!targetFolder) throw new Error('Enter the target folder');
    const unknown = targetFolder.replace(/\{(year|month|day|user)\}/g, '').match(/[{}]/);
    if (unknown) throw new Error('The target folder can use {year}, {month}, {day} and {user}');
    if (targetBase(targetFolder) === (folder || '/')) {
      throw new Error(targetFolder.includes('{')
        ? 'Put dated folders inside a folder of their own, such as /archive/{year}, or the rule would find its own files again'
        : 'The target folder must be a different folder');
    }
  }
  return {
    ...(existing ? { id: existing.id } : {}),
    name, trigger, action: action as Automation['action'], folder, filePattern, targetFolder,
    usernameFilter: String(raw.usernameFilter ?? '').trim() || null,
    onConflict: (raw.onConflict === 'replace' ? 'replace' : 'rename') as ConflictRule,
    olderThanDays: trigger === 'schedule' ? wholeNumber(raw.olderThanDays, 1, 36500, 'Enter after how many days (1 or more)') : null,
    intervalHours: trigger === 'schedule' ? wholeNumber(raw.intervalHours ?? 24, 1, 720, 'Run every 1 to 720 hours') : null,
    enabled: raw.enabled === true || raw.enabled === 'true' || raw.enabled === 1,
  };
}

/** When a scheduled rule runs next: an interval after its last run, or after it was created. */
export function nextRunAt(rule: Automation): Date | null {
  if (rule.trigger !== 'schedule' || !rule.enabled) return null;
  const from = Date.parse(rule.lastRunAt || rule.createdAt || '');
  return new Date((Number.isFinite(from) ? from : Date.now()) + rule.intervalHours! * HOUR_MS);
}

/** What clients see. */
export function describeAutomation(rule: Automation) {
  return { ...rule, nextRunAt: nextRunAt(rule)?.toISOString() ?? null };
}

// ── engine ───────────────────────────────────────────────────────────────

export interface RunResult {
  files: number;
  failed: number;
  message: string;
}

export interface AutomationPreview {
  files: number;
  bytes: number;
  /** the first PREVIEW_FILES of them */
  list: Array<{ username: string; path: string; size: number; modified: string }>;
}

interface PendingUpload {
  username: string;
  virtual: string;
  listenerId: number | null;
  /** the file as it was when last looked at */
  seen: string | null;
  timer: NodeJS.Timeout | null;
}

interface RecentRename { username: string; from: string; to: string; at: number }

const pendingKey = (username: string, virtual: string) => `${username}\0${virtual}`;
const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`;

export class AutomationEngine {
  private unsubscribe: () => void;
  private pending = new Map<string, PendingUpload>();
  private renames: RecentRename[] = [];
  /** uploads are handled one after another */
  private uploads: Promise<void> = Promise.resolve();
  private runs = new Map<number, Promise<RunResult>>();
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private settleMs: number;
  private checkEveryMs: number;

  constructor(private db: DatabaseManager, options: { settleMs?: number; checkEveryMs?: number } = {}) {
    this.settleMs = options.settleMs ?? SETTLE_MS;
    this.checkEveryMs = options.checkEveryMs ?? 60_000;
    this.unsubscribe = db.onActivity(activity => this.handle(activity));
  }

  /** Begin running scheduled rules. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(err => logger.error(`Scheduled actions failed: ${errorMessage(err)}`)); }, this.checkEveryMs);
    this.timer.unref?.();
  }

  /** Handle uploads that are still waiting, end running rules after their current file, and stop. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe();
    this.stopping = true;
    for (const upload of [...this.pending.values()]) {
      if (upload.timer) clearTimeout(upload.timer);
      this.take(upload);
    }
    await this.uploads;
    await Promise.allSettled(this.runs.values());
  }

  /** Wait for work that has begun (tests). */
  async idle(): Promise<void> {
    while (this.pending.size) await new Promise(resolve => setTimeout(resolve, 5));
    await this.uploads;
    await Promise.allSettled(this.runs.values());
  }

  // ── after an upload ──

  private handle(activity: ServerActivity): void {
    if (!activity.success) return;
    const word = (activity.action || '').split(/[\s(]/)[0];
    if (RENAME_ACTION.test(word)) this.renamed(activity.username, String(activity.path), activity.listenerId);
    else if (classifyActivity(activity) === 'upload') this.uploaded(activity);
  }

  private uploadRules(username: string): Automation[] {
    return this.db.listAutomations().filter(r => r.enabled && r.trigger === 'upload' && (!r.usernameFilter || r.usernameFilter === username));
  }

  private uploaded(activity: ServerActivity): void {
    if (!this.uploadRules(activity.username).length) return;
    const virtual = normalizeClientPath(activity.path);
    this.wait({ username: activity.username, virtual, listenerId: activity.listenerId, seen: null, timer: null });
  }

  /** Look at the file again once the settle time has passed. */
  private wait(upload: PendingUpload): void {
    const key = pendingKey(upload.username, upload.virtual);
    const previous = this.pending.get(key);
    if (previous?.timer) clearTimeout(previous.timer);
    this.pending.set(key, upload);
    this.fingerprint(upload).then(seen => { upload.seen ??= seen; }, () => undefined);
    upload.timer = setTimeout(() => {
      this.settled(upload).catch(err => {
        this.pending.delete(key);
        logger.error(`Automatic action for ${upload.virtual} failed: ${errorMessage(err)}`);
      });
    }, this.settleMs);
  }

  private async fingerprint(upload: PendingUpload): Promise<string | null> {
    const user = this.db.getUser(upload.username);
    const file = user && await userFile(this.db, this.db.getEffectiveVirtualPaths(user.id!), upload.virtual);
    return file ? `${file.size}:${file.mtime}` : null;
  }

  private async settled(upload: PendingUpload): Promise<void> {
    const now = await this.fingerprint(upload);
    // renamed or uploaded again while looking: that has its own timer
    if (this.pending.get(pendingKey(upload.username, upload.virtual)) !== upload || this.stopping) return;
    if (now === null) {
      this.pending.delete(pendingKey(upload.username, upload.virtual));
      // gone: deleted, or renamed before its upload was logged
      const rename = this.findRename(upload);
      if (rename) this.wait({ ...upload, virtual: rename, seen: null, timer: null });
      return;
    }
    if (now !== upload.seen) {
      upload.seen = now; // still changing
      this.wait(upload);
      return;
    }
    this.take(upload);
  }

  private take(upload: PendingUpload): void {
    this.pending.delete(pendingKey(upload.username, upload.virtual));
    this.uploads = this.uploads.then(() => this.process(upload)).catch(err => { logger.error(`Automatic action for ${upload.virtual} failed: ${errorMessage(err)}`); });
  }

  /** "old -> new" pairs a rename entry can mean (names may contain " -> " themselves). */
  private renamed(username: string, label: string, listenerId: number | null): void {
    const now = Date.now();
    this.renames = this.renames.filter(r => now - r.at < RENAMES_KEPT_MS).slice(-1000);
    if (!this.uploadRules(username).length) return;
    for (let at = label.indexOf(' -> '); at >= 0; at = label.indexOf(' -> ', at + 1)) {
      const from = normalizeClientPath(label.slice(0, at));
      const to = normalizeClientPath(label.slice(at + 4));
      this.renames.push({ username, from, to, at: now });
      for (const upload of [...this.pending.values()]) {
        if (upload.username !== username || !isUnder(upload.virtual, from)) continue;
        if (upload.timer) clearTimeout(upload.timer);
        this.pending.delete(pendingKey(username, upload.virtual));
        this.wait({ ...upload, virtual: to + upload.virtual.slice(from.length), seen: null, timer: null });
      }
      // a finished upload gets its name long after its last byte
      if (TEMPORARY_NAME.test(from) && !TEMPORARY_NAME.test(to)) this.wait({ username, virtual: to, listenerId, seen: null, timer: null });
    }
  }

  private findRename(upload: PendingUpload): string | null {
    const i = this.renames.findIndex(r => r.username === upload.username && isUnder(upload.virtual, r.from) && Date.now() - r.at < RENAMES_KEPT_MS);
    if (i < 0) return null;
    const [rename] = this.renames.splice(i, 1); // each rename is followed once
    return rename.to + upload.virtual.slice(rename.from.length);
  }

  /** Run the rules for one uploaded file, in order, until one has moved it away. */
  private async process(upload: PendingUpload): Promise<void> {
    if (TEMPORARY_NAME.test(upload.virtual)) return; // the client has not given it its name yet
    const user = this.db.getUser(upload.username);
    if (!user) return;
    for (const rule of this.uploadRules(upload.username)) {
      if (!ruleMatches(rule, user.username, upload.virtual)) continue;
      const file = await userFile(this.db, this.db.getEffectiveVirtualPaths(user.id!), upload.virtual);
      if (!file) return;
      try {
        const done = await this.apply(rule, user, file, upload.listenerId);
        this.db.recordAutomationRun(rule.id!, `ok: ${done}`);
      } catch (err) {
        this.fail(rule, user.username, file.virtual, err, upload.listenerId);
        this.db.recordAutomationRun(rule.id!, `failed: ${file.virtual}: ${errorMessage(err)}`);
        continue;
      }
      if (rule.action === 'move') return;
    }
  }

  // ── on a schedule ──

  /** Run the scheduled rules that are due. */
  async tick(now = new Date()): Promise<void> {
    for (const rule of this.db.listAutomations()) {
      const next = nextRunAt(rule);
      if (this.stopping || !next || next > now || this.runs.has(rule.id!)) continue;
      const result = await this.run(rule, now);
      if (result.files || result.failed) logger.info(`Automatic action "${rule.name}": ${result.message}`);
    }
  }

  /** Run a scheduled rule now (once at a time). */
  run(rule: Automation, now = new Date()): Promise<RunResult> {
    if (rule.trigger !== 'schedule') return Promise.reject(new Error('This rule runs by itself after each upload'));
    if (this.runs.has(rule.id!)) return Promise.reject(new ConflictError('This rule is running already'));
    const run = this.sweep(rule, now).finally(() => this.runs.delete(rule.id!));
    this.runs.set(rule.id!, run);
    return run;
  }

  private async sweep(rule: Automation, now: Date): Promise<RunResult> {
    let done = 0;
    let failed = 0;
    let error = '';
    let broken = false;
    try {
      for await (const { user, file } of this.oldFiles(rule, now)) {
        if (this.stopping) break;
        try {
          // a long run: the file may have been replaced since its folder was listed
          const now = await userFile(this.db, this.db.getEffectiveVirtualPaths(user.id!), file.virtual);
          // (S3 lists times in milliseconds, but tells those of a single object in seconds)
          if (!now || now.localPath !== file.localPath || now.size !== file.size || Math.floor(now.touched / 1000) !== Math.floor(file.touched / 1000)) continue;
          await this.apply(rule, user, now, null);
          done++;
        } catch (err) {
          if (errorCode(err) === 'ENOENT') continue; // deleted by someone else meanwhile
          failed++;
          error ||= `${file.virtual}: ${errorMessage(err)}`;
        }
      }
    } catch (err) {
      broken = true; // a folder that cannot be read: nothing more is done
      error ||= errorMessage(err);
    }
    // one entry per run, however many files failed
    if (error) this.fail(rule, rule.usernameFilter || 'system', rule.folder || '/', new Error(failed ? `${files(failed)} failed; ${error}` : error), null);
    const verb = rule.action === 'delete' ? 'deleted' : 'moved';
    const message = error ? `failed: ${files(done)} ${verb}${failed ? `, ${failed} failed` : ''} (${error})` : `ok: ${files(done)} ${verb}`;
    this.db.recordAutomationRun(rule.id!, message, now);
    return { files: done, failed: failed + (broken ? 1 : 0), message };
  }

  /** The files a scheduled rule applies to now. */
  private async *oldFiles(rule: Automation, now: Date): AsyncGenerator<{ user: User; file: UserFile }> {
    const before = now.getTime() - rule.olderThanDays! * DAY_MS;
    const seen = new Set<string>(); // folders that several users share
    const users = this.db.getAllUsers().filter(u => !rule.usernameFilter || u.username === rule.usernameFilter);
    if (rule.usernameFilter && !users.length) throw new Error(`There is no user "${rule.usernameFilter}"`);
    for (const user of users) {
      const vps = this.db.getEffectiveVirtualPaths(user.id!);
      for await (const file of userFilesBelow(this.db, vps, rule.folder || '/', virtual => inOwnTarget(rule, virtual))) {
        if (file.touched > before || !ruleMatches(rule, user.username, file.virtual) || seen.has(file.localPath)) continue;
        seen.add(file.localPath);
        yield { user, file };
      }
    }
  }

  /** What a scheduled rule would do now, without doing it. */
  async preview(rule: Automation, now = new Date()): Promise<AutomationPreview> {
    if (rule.trigger !== 'schedule') throw new Error('Only rules on a schedule have a preview');
    const out: AutomationPreview = { files: 0, bytes: 0, list: [] };
    for await (const { user, file } of this.oldFiles(rule, now)) {
      out.files++;
      out.bytes += file.size;
      if (out.list.length < PREVIEW_FILES) out.list.push({ username: user.username, path: file.virtual, size: file.size, modified: new Date(file.touched).toISOString() });
    }
    return out;
  }

  // ── both ──

  private async apply(rule: Automation, user: User, file: UserFile, listenerId: number | null): Promise<string> {
    if (rule.action === 'delete') {
      const outcome = await deleteUserFile(this.db, user, file);
      this.log(user.username, `AUTOMATION_DELETED${outcome === 'trashed' ? ' (to recycle bin)' : ''}`, file.virtual, listenerId, file.size);
      return `deleted ${file.virtual}`;
    }
    const copy = rule.action === 'copy';
    const folder = targetFolderFor(rule, user.username, file.virtual, new Date());
    const to = await transferFile(this.db, user, this.db.getEffectiveVirtualPaths(user.id!), file, folder, { copy, conflict: rule.onConflict });
    this.log(user.username, copy ? 'AUTOMATION_COPIED' : 'AUTOMATION_MOVED', `${file.virtual} -> ${to}`, listenerId, file.size);
    return `${copy ? 'copied' : 'moved'} ${file.virtual} to ${to}`;
  }

  private log(username: string, action: string, detail: string, listenerId: number | null, bytes?: number): void {
    this.db.logActivity({ listenerId, username, action, path: detail, success: true, bytes });
  }

  private fail(rule: Automation, username: string, virtual: string, err: unknown, listenerId: number | null): void {
    logger.warn(`Automatic action "${rule.name}" failed for ${virtual}: ${errorMessage(err)}`);
    this.db.logActivity({ listenerId, username, action: `AUTOMATION_FAILED (${rule.name}: ${errorMessage(err)})`, path: virtual, success: false });
  }
}
