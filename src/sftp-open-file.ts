/**
 * The files an SFTP client has open: reads and writes in flight on them, their
 * order, and the staging copies behind files in cloud storage.
 */
import * as fs from 'fs';
import { DatabaseManager } from './database';
import { UploadHasher, uploadChecksum } from './checksum';
import { CloudTarget, StagedDownload, cloudTarget, stagingFile } from './cloud-storage';
import { TransferHandle } from './transfers';

export const SFTP_STATUS_CODE = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  BAD_MESSAGE: 5,
  OP_UNSUPPORTED: 8
};

export const SFTP_OPEN_MODE = {
  READ: 0x00000001,
  WRITE: 0x00000002,
  APPEND: 0x00000004,
  CREAT: 0x00000008,
  TRUNC: 0x00000010,
  EXCL: 0x00000020
};

/**
 * Any of these changes the file, so write permission is needed. TRUNC counts on
 * its own too: without WRITE it still empties the file.
 */
export const SFTP_WRITE_FLAGS = SFTP_OPEN_MODE.WRITE | SFTP_OPEN_MODE.APPEND | SFTP_OPEN_MODE.CREAT | SFTP_OPEN_MODE.TRUNC;

/** An SFTP handle on a cloud file: the client reads / writes a local staging copy. */
export interface CloudFile {
  target: CloudTarget;
  temp: string;
  download?: StagedDownload;
}

/**
 * A file the client has open. Reads and writes run on libuv's thread pool;
 * `pending` counts those in flight so the fd is never closed (and its number
 * handed to another open) underneath them.
 */
export interface OpenFile {
  path: string;
  localPath: string;
  /** opened with the READ flag (Read permission checked): only then may READs use it */
  read: boolean;
  write: boolean;
  appendOnly?: boolean;
  bytes: number;
  end: number;
  live: TransferHandle;
  cloud?: CloudFile;
  /** hashes an upload into an empty file as it arrives (no read-back at CLOSE) */
  hasher?: UploadHasher;
  pending: number;
  drained: Array<() => void>;
  /** byte ranges of READs / WRITEs in flight (see rangeTurn) */
  ranges: Set<InFlightRange>;
  /** opened with O_APPEND: the kernel writes at the end, whatever the offset */
  appendMode?: boolean;
  /** the user's quota usage being measured: WRITEs wait for it (see OPEN) */
  quotaReady?: Promise<void>;
}

/** End an operation counted in `pending` that did not go through onFd. */
export function releasePending(open: OpenFile): void {
  if (--open.pending === 0) open.drained.splice(0).forEach(fn => fn());
}

/** Note on the file when its quota measurement is done, so later WRITEs no longer wait. */
export function trackQuotaReady(open: OpenFile, ready: Promise<void> | undefined): void {
  if (!ready) return;
  open.quotaReady = ready;
  ready.then(() => { if (open.quotaReady === ready) open.quotaReady = undefined; });
}

interface InFlightRange { start: number; end: number; write: boolean; done: Promise<void> }

/**
 * Run an fs call on an open file's fd, counted in `pending` from now on, even
 * while it waits for `after` (an overlapping request it must follow).
 */
export function onFd<T>(open: OpenFile, op: (done: (err: NodeJS.ErrnoException | null, value?: T) => void) => void, after?: Promise<void> | null): Promise<T> {
  open.pending++;
  const run = () => new Promise<T>((resolve, reject) => {
    const done = (err: NodeJS.ErrnoException | null, value?: T) => {
      releasePending(open);
      if (err) reject(err);
      else resolve(value as T);
    };
    // fs calls throw at once for arguments they cannot take: still no longer in
    // flight, or CLOSE would wait for it forever
    try { op(done); } catch (err) { done(err as NodeJS.ErrnoException); }
  });
  return after ? after.then(run) : run();
}

/**
 * The SFTP spec lets a server run non-overlapping READs and WRITEs on a file
 * in parallel, but overlapping ones must take effect in the order they were
 * received. Registers [start, end) and returns what it has to wait for (null:
 * nothing) and the call that marks it finished.
 */
export function rangeTurn(open: OpenFile, start: number, end: number, write: boolean): { after: Promise<void> | null; finish: () => void } {
  const blockers: Promise<void>[] = [];
  for (const r of open.ranges) {
    // with O_APPEND every write lands at the end of the file, so writes go
    // one at a time in the order received (as they did when they were synchronous)
    const overlaps = open.appendMode || (r.start < end && start < r.end);
    if (overlaps && (write || r.write)) blockers.push(r.done);
  }
  let finished!: () => void;
  const entry: InFlightRange = { start, end, write, done: new Promise<void>(resolve => { finished = resolve; }) };
  open.ranges.add(entry);
  return {
    after: blockers.length ? Promise.all(blockers).then(() => undefined) : null,
    finish: () => { open.ranges.delete(entry); finished(); },
  };
}

/** Resolves once no fs call is in flight on the file. */
export function whenIdle(open: OpenFile): Promise<void> {
  return open.pending === 0 ? Promise.resolve() : new Promise(resolve => open.drained.push(resolve));
}

/**
 * Longest READ answered, as OpenSSH's sftp-server does: the client chooses the
 * length (up to 4 GB) and a short read is legal, so larger requests get less.
 */
export const MAX_READ_LENGTH = 256 * 1024 - 1024;

/** fs.realpath (the JavaScript implementation, like the realpathSync it replaces), as a promise. */
export function realpathOf(p: string): Promise<string> {
  return new Promise((resolve, reject) => fs.realpath(p, (err, real) => err ? reject(err) : resolve(real)));
}

/** Directory entries sent per READDIR reply (clients ask until EOF). */
export const READDIR_PAGE = 128;
/** ... and names in it, in bytes: clients refuse packets over 256 KB, and object names can be 1 KB (each is sent twice). */
export const READDIR_PAGE_NAME_BYTES = 64 * 1024;

/** A byte position the file system can take (SFTP offsets are 64-bit, JavaScript's exact integers 53). */
export const validRange = (offset: number, length: number): boolean => offset >= 0 && Number.isSafeInteger(offset + length);

export function withCloud<T>(db: DatabaseManager, localPath: string, fn: (t: CloudTarget) => Promise<T>): Promise<T> {
  return Promise.resolve().then(() => fn(cloudTarget(db, localPath)!));
}

/**
 * Open a cloud object: reads stream it into the staging file (READs wait for
 * the bytes they need); edits that keep existing content download it first.
 */
export async function openCloudFile(db: DatabaseManager, localPath: string, flags: number) {
  const target = cloudTarget(db, localPath)!;
  const write = flags & SFTP_WRITE_FLAGS;
  const existing = await target.backend.stat(target.key);
  if (existing?.isDir) throw Object.assign(new Error('Is a folder'), { code: 'EISDIR' });
  if ((flags & SFTP_OPEN_MODE.EXCL) && existing) throw Object.assign(new Error('Already exists'), { code: 'EEXIST' });
  if (!existing && !(write && (flags & SFTP_OPEN_MODE.CREAT))) throw Object.assign(new Error('Not found'), { code: 'ENOENT' });
  const temp = stagingFile();
  const fd = fs.openSync(temp, 'w+', 0o600);
  const cloud: CloudFile = { target, temp };
  try {
    const keep = !!existing && !(flags & SFTP_OPEN_MODE.TRUNC);
    if (keep && existing!.size > 0) {
      cloud.download = new StagedDownload(fd, await target.backend.read(target.key));
      if (write) await cloud.download.ready(Number.MAX_SAFE_INTEGER);
    }
    return {
      fd,
      cloud,
      size: write && keep ? existing!.size : 0,
      replacedSize: write && existing && (flags & SFTP_OPEN_MODE.TRUNC) ? existing.size : 0,
    };
  } catch (err) {
    fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

/** On CLOSE: upload a written staging file (returns its checksum), then remove it. */
export async function finishCloudFile(db: DatabaseManager, cloud: CloudFile, write: boolean, hasher?: UploadHasher): Promise<string | undefined> {
  try {
    if (!write) {
      cloud.download?.cancel();
      return undefined;
    }
    const sum = await uploadChecksum(db, cloud.temp, hasher);
    await cloud.target.backend.write(cloud.target.key, fs.createReadStream(cloud.temp));
    return sum;
  } finally {
    fs.rmSync(cloud.temp, { force: true });
  }
}

export function discardCloudFile(cloud: CloudFile): void {
  cloud.download?.cancel();
  fs.rmSync(cloud.temp, { force: true });
}
