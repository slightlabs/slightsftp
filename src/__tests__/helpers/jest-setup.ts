// Keep generated TLS certificates and SSH host keys out of the repository
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// (global-setup.ts gives each run a fresh folder; this is the fallback when
// a test file is run without it)
if (!process.env.SLIGHTSFTP_CERT_DIR) {
  process.env.SLIGHTSFTP_CERT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'slightsftp-test-keys-'));
}

// never call the real GitHub API from tests
process.env.SLIGHTSFTP_NO_UPDATE_CHECK = process.env.SLIGHTSFTP_NO_UPDATE_CHECK || '1';
