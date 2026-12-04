/**
 * The test run itself: every run starts from the same state (see
 * helpers/global-setup.ts), so a pass here means a pass on a fresh CI runner.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CERT_FILE, KEY_FILE, SSH_HOST_KEY_FILE } from '../tls';

describe('test environment', () => {
  const dir = process.env.SLIGHTSFTP_CERT_DIR!;

  test('keys live in a folder of this run, not one shared between runs', () => {
    expect(dir).toBeTruthy();
    expect(dir).not.toBe(path.join(os.tmpdir(), 'slightsftp-test-keys'));
    expect(path.basename(dir)).toMatch(/^slightsftp-test-keys-/);
  });

  test('the SSH host key and TLS certificate exist before any test runs', () => {
    for (const file of [SSH_HOST_KEY_FILE, CERT_FILE, KEY_FILE]) {
      expect(fs.existsSync(path.join(dir, file))).toBe(true);
    }
  });
});
