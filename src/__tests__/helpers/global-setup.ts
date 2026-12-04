/**
 * Once per test run: a fresh, empty folder for generated TLS certificates and
 * SSH host keys, with both created up front.
 *
 * Every run (a laptop that has run the tests before, or a brand-new CI runner)
 * so starts from the same state, whatever order the test files run in. A
 * shared folder in the system temp directory used to keep keys between local
 * runs, which hid a test that only failed where no key existed yet.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export default async function globalSetup(): Promise<void> {
  if (process.env.SLIGHTSFTP_CERT_DIR) return; // chosen by whoever runs the tests
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slightsftp-test-keys-'));
  process.env.SLIGHTSFTP_CERT_DIR = dir;
  process.env.SLIGHTSFTP_TEST_KEYS_OWNED = dir; // removed again by global-teardown
  const tls = await import('../../tls');
  tls.setCertificateDir(dir);
  tls.loadOrCreateHostKey(dir);
  await tls.getServerCertificate();
}
