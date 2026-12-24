/**
 * OpenSSH extensions to SFTP version 3: posix-rename, statvfs / fstatvfs and
 * fsync. ssh2 hands their requests over ("EXTENDED"), but has no way for a
 * server to announce them, nor to send the reply statvfs needs. Both are done
 * here, on ssh2's own output path. Should its internals change, clients are
 * told of no extensions and work as before (sftp-extensions.test.ts notices).
 */
import { SFTPWrapper } from 'ssh2';

/** Announced to clients: name and version, as OpenSSH's sftp-server has them. */
export const SFTP_EXTENSIONS: ReadonlyArray<readonly [name: string, version: string]> = [
  ['posix-rename@openssh.com', '1'],
  ['statvfs@openssh.com', '2'],
  ['fstatvfs@openssh.com', '2'],
  ['fsync@openssh.com', '1'],
];

const EXTENDED_REPLY = 201;
/** ssh2's whole answer to INIT: length 5, type VERSION (2), version 3. */
const PLAIN_VERSION = Buffer.from([0, 0, 0, 5, 2, 0, 0, 0, 3]);

interface Outgoing { id: number; window: number; packetSize: number; state: string }
interface Protocol { channelData(id: number, data: Buffer): void }
interface Internals { _protocol: Protocol; _buffer: unknown[]; outgoing: Outgoing }

const string = (text: string) => {
  const bytes = Buffer.from(text, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};

function packet(body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

/** Add the list of extensions to the VERSION answer of a session that has just been accepted. */
export function announceExtensions(sftp: SFTPWrapper): void {
  const channel = sftp as unknown as Partial<Internals>;
  const protocol = channel._protocol;
  if (!protocol || typeof protocol.channelData !== 'function' || !channel.outgoing) return;
  const announced = packet(Buffer.concat([PLAIN_VERSION.subarray(4), ...SFTP_EXTENSIONS.flatMap(([name, version]) => [string(name), string(version)])]));

  // the first thing the server sends is the VERSION packet: look at that one, then step aside
  const channelData = (id: number, data: Buffer) => {
    channel._protocol = protocol;
    const { window, packetSize } = channel.outgoing!;
    const extra = announced.length - PLAIN_VERSION.length;
    if (!data.equals(PLAIN_VERSION) || window < extra || packetSize < announced.length) return protocol.channelData(id, data);
    channel.outgoing!.window -= extra; // ssh2 has already counted its own packet
    protocol.channelData(id, announced);
  };
  channel._protocol = new Proxy(protocol, {
    get(target, key) {
      if (key === 'channelData') return channelData;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set: (target, key, value) => Reflect.set(target, key, value, target),
  });
}

/**
 * Drop replies that are ready only after the client has gone (a read that
 * finished late, or one held back by a speed limit). ssh2 1.x ignores them, but
 * 2.x throws, and from a timer that would take the whole server down.
 */
export function dropLateReplies(sftp: SFTPWrapper): void {
  const channel = sftp as unknown as Record<string, (...args: unknown[]) => unknown> & {
    incoming?: { state: string }; outgoing?: { state: string };
  };
  const closed = (side?: { state: string }) => side !== undefined && side.state !== 'open';
  for (const name of ['status', 'handle', 'data', 'name', 'attrs']) {
    const send = channel[name];
    channel[name] = (...args) => {
      if (!closed(channel.incoming) && !closed(channel.outgoing)) send.apply(channel, args);
    };
  }
}

/** The strings of an extended request, or null when it is malformed. */
export function extensionStrings(data: Buffer | undefined, count: number): Buffer[] | null {
  const out: Buffer[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (!data || at + 4 > data.length) return null;
    const end = at + 4 + data.readUInt32BE(at);
    if (end > data.length) return null;
    out.push(data.subarray(at + 4, end));
    at = end;
  }
  return out;
}

export interface VolumeInfo {
  blockSize: number;
  blocks: number;
  free: number;
  files: number;
  filesFree: number;
}

/** Space as a user sees it: the disk's, or less when their quota ends first. */
export function volumeFor(disk: VolumeInfo | null, quota: { quotaBytes: number; usedBytes: number } | null): VolumeInfo | null {
  if (!quota) return disk;
  const blockSize = disk?.blockSize || 4096;
  const blocks = Math.ceil(quota.quotaBytes / blockSize);
  const left = Math.floor(Math.max(0, quota.quotaBytes - quota.usedBytes) / blockSize);
  return {
    blockSize,
    blocks: disk ? Math.min(blocks, disk.blocks) : blocks,
    free: disk ? Math.min(left, disk.free) : left,
    files: disk?.files ?? 0,
    filesFree: disk?.filesFree ?? 0,
  };
}

/** Answer statvfs / fstatvfs. Resolves to false when the client takes no more data (it has gone). */
export async function replyVolume(sftp: SFTPWrapper, reqId: number, info: VolumeInfo): Promise<boolean> {
  const body = Buffer.alloc(5 + 11 * 8);
  body[0] = EXTENDED_REPLY;
  body.writeUInt32BE(reqId, 1);
  const NAME_MAX = 255;
  const values = [info.blockSize, info.blockSize, info.blocks, info.free, info.free, info.files, info.filesFree, info.filesFree, 0, 0, NAME_MAX];
  values.forEach((v, i) => body.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(v))), 5 + i * 8));
  const reply = packet(body);

  const channel = sftp as unknown as Internals;
  // only between whole packets, and when it fits: ssh2 may be holding part of one back
  for (let waited = 0; waited < 10_000; waited += 20) {
    const { outgoing } = channel;
    if (outgoing.state !== 'open') return false;
    if (channel._buffer.length === 0 && outgoing.window > reply.length && outgoing.packetSize >= reply.length) {
      outgoing.window -= reply.length;
      channel._protocol.channelData(outgoing.id, reply);
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}
