/**
 * Per-user storage quotas. A user's usage is the total size of the files in
 * the folders their virtual paths map to (each folder counted once), local or
 * in cloud storage, plus their files in the recycle bin.
 * Usage is measured once, then kept as a running figure: uploads adjust it as
 * they land, and once it is older than CACHE_MS the next upload refreshes it
 * in the background instead of waiting for a full walk of the user's folders.
 * After deletes / renames / quota changes (invalidate) the next measurement
 * is awaited, so freed space is seen at once.
 */
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseManager } from './database';
import { User } from './types';
import { getBackend, isCloudPath, parseCloudPath } from './cloud-storage';

const CACHE_MS = 30_000;
/** Files stat'ed at once while measuring a folder. */
const STAT_BATCH = 64;

export class QuotaExceededError extends Error {
  code = 'EQUOTA';
  constructor(public quotaBytes: number) {
    super(`Storage quota exceeded (limit ${formatQuota(quotaBytes)})`);
  }
}

export function formatQuota(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${Math.round(v * 10) / 10} ${units[i]}`;
}

async function folderSize(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    const files: string[] = [];
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) files.push(full);
      // symlinks are not followed
    }
    for (let i = 0; i < files.length; i += STAT_BATCH) {
      const sizes = await Promise.all(files.slice(i, i + STAT_BATCH).map(f => fs.promises.stat(f).then(st => st.size, () => 0)));
      for (const size of sizes) total += size;
    }
  }
  return total;
}

/** Roots that are not inside another root, so nothing is counted twice. */
function distinctRoots(localPaths: string[]): string[] {
  const resolved = Array.from(new Set(localPaths.map(p => path.resolve(p)))).sort((a, b) => a.length - b.length);
  const out: string[] = [];
  for (const p of resolved) {
    if (!out.some(r => p === r || p.startsWith(r + path.sep))) out.push(p);
  }
  return out;
}

/** The same for cloud://<id>/<prefix> roots. */
function distinctCloudRoots(paths: string[]): string[] {
  const sorted = Array.from(new Set(paths.map(p => p.replace(/\/+$/, '')))).sort((a, b) => a.length - b.length);
  const out: string[] = [];
  for (const p of sorted) {
    if (!out.some(r => p === r || p.startsWith(r + '/'))) out.push(p);
  }
  return out;
}

export interface QuotaUsage {
  usedBytes: number;
  quotaBytes: number | null;
}

interface CachedUsage {
  used: number;
  at: number;
  /** invalidated: the next usage() waits for a fresh measurement */
  dirty: boolean;
}

interface Scan {
  promise: Promise<number>;
  /** bytes adjusted while the scan runs (it may not have seen them) */
  delta: number;
  /** the user's invalidation state when it started */
  generation: string;
}

export class QuotaManager {
  private cache = new Map<string, CachedUsage>();
  /** measurements in progress: concurrent callers share one walk of the folders */
  private scans = new Map<string, Scan>();
  /** bumped by invalidate(): a scan started before it may predate a delete */
  private generations = new Map<string, number>();
  private globalGeneration = 0;

  constructor(private db: DatabaseManager) {}

  private generation(username: string): string {
    return `${this.globalGeneration}:${this.generations.get(username) ?? 0}`;
  }

  async usage(user: User): Promise<QuotaUsage> {
    const quotaBytes = user.quotaBytes ?? null;
    const cached = this.cache.get(user.username);
    if (cached && !cached.dirty) {
      // a running figure: refresh it in the background once it is old
      if (Date.now() - cached.at >= CACHE_MS) this.refresh(user).catch(() => undefined);
      return { usedBytes: cached.used, quotaBytes };
    }
    return { usedBytes: await this.refresh(user), quotaBytes };
  }

  /** Measure the user's usage, joining a measurement already in progress. */
  private refresh(user: User): Promise<number> {
    const generation = this.generation(user.username);
    const running = this.scans.get(user.username);
    if (running && running.generation === generation) return running.promise;

    const scan: Scan = { promise: Promise.resolve(0), delta: 0, generation };
    scan.promise = this.measure(user).then(measured => {
      // Bytes adjusted during the walk: it may have seen all, some or none of
      // them (a file being uploaded is stat'ed partway), so the truth lies
      // between measured and measured + delta. The running figure, which
      // counted each byte once, is the best estimate in that range; on a first
      // measurement there is none, and the upper end is the safe guess.
      const low = measured + Math.min(0, scan.delta);
      const high = measured + Math.max(0, scan.delta);
      const running = this.cache.get(user.username)?.used;
      const estimate = scan.delta === 0 ? measured
        : running === undefined ? measured + scan.delta
        : Math.min(high, Math.max(low, running));
      const used = Math.max(0, estimate);
      if (this.scans.get(user.username) === scan) this.scans.delete(user.username);
      // invalidated while measuring: keep the figure but measure again next time
      this.cache.set(user.username, { used, at: Date.now(), dirty: this.generation(user.username) !== generation });
      return used;
    }, err => {
      if (this.scans.get(user.username) === scan) this.scans.delete(user.username);
      throw err;
    });
    this.scans.set(user.username, scan);
    return scan.promise;
  }

  /** A full walk of the user's folders (and cloud prefixes). */
  private async measure(user: User): Promise<number> {
    const localPaths = this.db.getVirtualPaths(user.id!).map(vp => vp.localPath);
    const roots = distinctRoots(localPaths.filter(p => !isCloudPath(p)));
    const local = await Promise.all(roots.map(folderSize));
    let used = local.reduce((a, b) => a + b, 0);
    for (const root of distinctCloudRoots(localPaths.filter(isCloudPath))) {
      const target = parseCloudPath(root);
      if (!target) continue;
      try {
        used += await getBackend(this.db, target.connectionId).usage(target.prefix);
      } catch {
            // an unreachable bucket counts as empty rather than blocking every upload
          }
        }
        // Their files in the recycle bin still take disk space until purged: without
        // this, uploading and deleting in a loop filled the server's disk past any quota
        try {
          for (const item of this.db.listTrashItems(user.username)) used += item.size || 0;
        } catch { /* no recycle bin table (test doubles) */ }
        return used;
  }

  /** Throws QuotaExceededError when adding `bytes` would go over the user's quota. */
  async assertRoom(user: User, bytes: number): Promise<void> {
    if (!user.quotaBytes) return;
    const { usedBytes } = await this.usage(user);
    if (usedBytes + Math.max(0, bytes) > user.quotaBytes) throw new QuotaExceededError(user.quotaBytes);
  }

  /** Synchronous check against the cached usage (for per-chunk SFTP / FTP writes). */
  wouldExceed(user: User, additionalBytes: number): boolean {
    if (!user.quotaBytes) return false;
    const cached = this.cache.get(user.username);
    return (cached?.used ?? 0) + additionalBytes > user.quotaBytes;
  }

  /** Record bytes added (or removed, when negative) without re-scanning. */
  adjust(username: string, delta: number): void {
    const cached = this.cache.get(username);
    if (cached) cached.used = Math.max(0, cached.used + delta);
    const scan = this.scans.get(username);
    if (scan) scan.delta += delta;
  }

  /**
   * Usage changed in ways not adjusted for (deletes, renames, quota or folder
   * changes): the next usage() measures again and waits for it. Until then
   * the last figure still guards per-chunk checks.
   */
  invalidate(username?: string): void {
    if (username) {
      this.generations.set(username, (this.generations.get(username) ?? 0) + 1);
      const cached = this.cache.get(username);
      if (cached) cached.dirty = true;
    } else {
      this.globalGeneration++;
      for (const cached of this.cache.values()) cached.dirty = true;
    }
  }
}

const managers = new WeakMap<DatabaseManager, QuotaManager>();

export function getQuotaManager(db: DatabaseManager): QuotaManager {
  let m = managers.get(db);
  if (!m) {
    m = new QuotaManager(db);
    managers.set(db, m);
  }
  return m;
}

/** Parse a quota from a form: megabytes (number / string) → bytes, empty → null. */
export function quotaFromMegabytes(value: unknown): number | null {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const mb = Number(value);
  if (!Number.isFinite(mb) || mb <= 0) throw new Error('Quota must be a positive number of megabytes');
  return Math.round(mb * 1024 * 1024);
}

/**
 * A pass-through stream for HTTP uploads that fails with QuotaExceededError as
 * soon as the upload would exceed the user's quota.
 */
export function quotaLimiter(manager: QuotaManager, user: User, replacedBytes = 0): import('stream').Transform {
  const { Transform } = require('stream') as typeof import('stream');
  let credit = replacedBytes; // an overwritten file's old size is freed first
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      const fromCredit = Math.min(credit, chunk.length);
      credit -= fromCredit;
      const growth = chunk.length - fromCredit;
      if (growth && manager.wouldExceed(user, growth)) return cb(new QuotaExceededError(user.quotaBytes!));
      if (growth) manager.adjust(user.username, growth);
      cb(null, chunk);
    },
  });
}
