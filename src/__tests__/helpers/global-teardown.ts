import * as fs from 'fs';

/** Removes the run's key folder made by global-setup. */
export default async function globalTeardown(): Promise<void> {
  const dir = process.env.SLIGHTSFTP_TEST_KEYS_OWNED;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}
