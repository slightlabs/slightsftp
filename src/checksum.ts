import * as crypto from 'crypto';
import * as fs from 'fs';
import { Transform } from 'stream';
import { DatabaseManager } from './database';

/** SHA-256 (hex) of a file, streamed so large uploads don't load into memory. */
export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(filePath)
      .on('data', chunk => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/** Upload checksums are on unless the `checksumUploads` setting is "false". */
export function checksumsEnabled(db: DatabaseManager): boolean {
  try {
    return db.getSetting('checksumUploads') !== 'false';
  } catch {
    return false;
  }
}

/** Out-of-order bytes an UploadHasher holds while waiting for the gap before them. */
const MAX_HELD_BYTES = 4 * 1024 * 1024;

/**
 * SHA-256 of an upload computed as its bytes arrive, so the finished file
 * need not be read back from disk. It holds while the bytes fill an empty
 * file from the start: chunks that arrive a little early (pipelining clients
 * such as ssh2's fastPut send them as their local reads complete) wait until
 * the gap before them is filled. Anything else (a rewrite, an overlap, too
 * much waiting, a failed write) gives it up, and the file is read back.
 */
export class UploadHasher {
  private hash: crypto.Hash | null = crypto.createHash('sha256');
  private length = 0;
  /** early chunks by offset */
  private held = new Map<number, Buffer>();
  private heldBytes = 0;

  /** Bytes about to be written at `offset`. */
  update(offset: number, data: Buffer): void {
    if (!this.hash) return;
    if (offset < this.length || this.held.has(offset)) return this.giveUp(); // a rewrite
    if (offset > this.length) {
      this.heldBytes += data.length;
      if (this.heldBytes > MAX_HELD_BYTES) return this.giveUp();
      this.held.set(offset, data);
      return;
    }
    this.hash.update(data);
    this.length += data.length;
    // the gap is filled: take the early chunks that now follow on
    for (let next = this.held.get(this.length); next; next = this.held.get(this.length)) {
      this.held.delete(this.length);
      this.heldBytes -= next.length;
      this.hash.update(next);
      this.length += next.length;
    }
  }

  /** Bytes appended in order (stream uploads). */
  append(data: Buffer): void {
    this.update(this.length, data);
  }

  /** The bytes hashed no longer match the file (e.g. a write failed). */
  giveUp(): void {
    this.hash = null;
    this.held.clear();
    this.heldBytes = 0;
  }

  /** The digest, if every byte of a file of `size` bytes went through in order. */
  digest(size: number): string | undefined {
    if (!this.hash || this.held.size > 0 || size !== this.length) return undefined;
    const sum = this.hash.digest('hex');
    this.hash = null;
    return sum;
  }
}

/** A hasher for a new upload, or undefined when checksums are off. */
export function uploadHasher(db: DatabaseManager): UploadHasher | undefined {
  return checksumsEnabled(db) ? new UploadHasher() : undefined;
}

/** A pass-through stage that feeds a stream upload to a hasher. */
export function hashStage(hasher: UploadHasher | undefined): Transform {
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hasher?.append(chunk);
      cb(null, chunk);
    },
  });
}

/**
 * Checksum for an upload's activity entry, or undefined when disabled /
 * unreadable. Uses the hasher when it saw the whole file, else reads the file.
 */
export async function uploadChecksum(db: DatabaseManager, filePath: string, hasher?: UploadHasher): Promise<string | undefined> {
  if (!checksumsEnabled(db)) return undefined;
  if (hasher) {
    const size = await fs.promises.stat(filePath).then(st => st.size, () => -1);
    const sum = hasher.digest(size);
    if (sum) return sum;
  }
  return sha256File(filePath).catch(() => undefined);
}
