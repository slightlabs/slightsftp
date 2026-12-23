/**
 * Which cryptographic algorithms the listeners offer.
 *
 * SSH (setting sshAlgorithms):
 *   modern      (default) what ssh-audit and Mozilla's OpenSSH guidelines
 *               recommend: no SHA-1 anywhere (no "ssh-rsa" host key
 *               signatures, which OpenSSH itself turned off in 8.8, and no
 *               hmac-sha1), only curve25519 / large-group key exchange,
 *               AEAD or CTR ciphers with encrypt-then-MAC. Every OpenSSH
 *               since 7.2, PuTTY 0.75, WinSCP 5.18 and FileZilla 3.53 qualify.
 *   compatible  the ssh2 library's defaults, adding SHA-1 host key
 *               signatures and MACs and NIST curves for older clients and
 *               embedded devices.
 *
 * TLS for HTTPS and FTPS (setting tlsMinVersion): TLSv1.2 (default, Node's
 * own minimum) or TLSv1.3.
 */
import type { TLSSocket } from 'tls';

export type SshAlgorithmProfile = 'modern' | 'compatible';
export type TlsMinVersion = 'TLSv1.2' | 'TLSv1.3';

interface SettingsReader {
  getSetting(key: string): string | undefined;
}

export const MODERN_SSH_ALGORITHMS = {
  kex: [
    'mlkem768x25519-sha256', // post-quantum hybrid: ssh2 2 under Node 24.7 or later
    'curve25519-sha256',
    'curve25519-sha256@libssh.org',
    'diffie-hellman-group16-sha512',
    'diffie-hellman-group18-sha512',
  ],
  serverHostKey: ['ssh-ed25519', 'rsa-sha2-512', 'rsa-sha2-256'],
  cipher: [
    'chacha20-poly1305@openssh.com',
    'aes256-gcm@openssh.com',
    'aes128-gcm@openssh.com',
    'aes256-ctr',
    'aes192-ctr',
    'aes128-ctr',
  ],
  hmac: ['hmac-sha2-512-etm@openssh.com', 'hmac-sha2-256-etm@openssh.com', 'hmac-sha2-512', 'hmac-sha2-256'],
  compress: ['none', 'zlib@openssh.com', 'zlib'],
};

export function sshAlgorithmProfile(db: SettingsReader): SshAlgorithmProfile {
  return db.getSetting('sshAlgorithms') === 'compatible' ? 'compatible' : 'modern';
}

/**
 * What this ssh2 build supports: it depends on the crypto library underneath
 * (Electron's BoringSSL has no ChaCha20-Poly1305, for one), and ssh2 refuses
 * to start a server with an algorithm it cannot do.
 */
function supportedBySsh2(): Record<keyof typeof MODERN_SSH_ALGORITHMS, string[]> | null {
  try {
    const c = require('ssh2/lib/protocol/constants.js');
    return { kex: c.SUPPORTED_KEX, serverHostKey: c.SUPPORTED_SERVER_HOST_KEY, cipher: c.SUPPORTED_CIPHER, hmac: c.SUPPORTED_MAC, compress: c.SUPPORTED_COMPRESSION };
  } catch {
    return null; // layout changed: offer the list as is
  }
}

/** The modern list, limited to what the running ssh2 supports. */
export function modernSshAlgorithms(supported = supportedBySsh2()): typeof MODERN_SSH_ALGORITHMS {
  if (!supported) return MODERN_SSH_ALGORITHMS;
  const out = {} as typeof MODERN_SSH_ALGORITHMS;
  for (const key of Object.keys(MODERN_SSH_ALGORITHMS) as Array<keyof typeof MODERN_SSH_ALGORITHMS>) {
    const available = Array.isArray(supported[key]) ? MODERN_SSH_ALGORITHMS[key].filter(a => supported[key].includes(a)) : MODERN_SSH_ALGORITHMS[key];
    out[key] = available.length ? available : MODERN_SSH_ALGORITHMS[key];
  }
  return out;
}

/**
 * ssh2 offers this key exchange by default, but cannot do it as a server: a client
 * that prefers it would be disconnected, although both sides have others in common.
 */
const NOT_FOR_SERVERS = ['diffie-hellman-group-exchange-sha256'];

/** The `algorithms` option for ssh2.Server; "compatible" is the library defaults. */
export function sshServerAlgorithms(db: SettingsReader): typeof MODERN_SSH_ALGORITHMS | { kex: { remove: string[] } } {
  return sshAlgorithmProfile(db) === 'modern' ? modernSshAlgorithms() : { kex: { remove: NOT_FOR_SERVERS } };
}

export function tlsMinVersion(db: SettingsReader): TlsMinVersion {
  return db.getSetting('tlsMinVersion') === 'TLSv1.3' ? 'TLSv1.3' : 'TLSv1.2';
}

/** Options shared by the HTTPS server and FTPS listeners. */
export function tlsServerOptions(db: SettingsReader): { minVersion: TlsMinVersion; honorCipherOrder: true } {
  return { minVersion: tlsMinVersion(db), honorCipherOrder: true };
}

export type { TLSSocket };
