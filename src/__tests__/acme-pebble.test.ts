/**
 * The ACME client against Pebble, Let's Encrypt's test CA: the real protocol
 * (nonces, signed requests, account, order, authorizations, challenge,
 * finalize with our CSR, certificate download), then a renewal for other names
 * with the same account.
 *
 * Runs only when PEBBLE_DIRECTORY is set (CI starts Pebble), e.g.:
 *   docker run -d -p 14000:14000 -e PEBBLE_VA_ALWAYS_VALID=1 ghcr.io/letsencrypt/pebble
 *   docker cp <container>:/test/certs/pebble.minica.pem pebble-ca.pem
 *   NODE_EXTRA_CA_CERTS=pebble-ca.pem PEBBLE_DIRECTORY=https://localhost:14000/dir npx jest acme-pebble
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseManager } from '../database';
import { ACME_SETTING, AcmeManager, describeCertificate, readAcmeStatus } from '../acme';
import { setCertificateDir } from '../tls';
import { makeTempDir, removeDir } from './helpers/test-env';

const directory = process.env.PEBBLE_DIRECTORY;
const maybe = directory ? describe : describe.skip;
jest.setTimeout(120000);

maybe('ACME against Pebble', () => {
  let dir: string;
  let db: DatabaseManager;
  beforeAll(async () => {
    dir = makeTempDir('pebble');
    setCertificateDir(dir);
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
  });
  afterAll(() => { db.close(); removeDir(dir); });

  // the directory is a local https:// URL, so the settings are written directly
  const configure = (domains: string[]) =>
    db.setSetting(ACME_SETTING, JSON.stringify({ enabled: true, agreeTos: true, domains, email: 'ops@example.com', directory, httpPort: 0 }));

  test('issues a certificate for the configured names', async () => {
    configure(['files.example.com', 'www.example.com']);
    const issued = await new AcmeManager(db).issueNow();
    expect(issued!.domains.sort()).toEqual(['files.example.com', 'www.example.com']);
    const chain = fs.readFileSync(db.getSetting('tlsCertPath')!, 'utf8');
    expect((chain.match(/BEGIN CERTIFICATE/g) || []).length).toBeGreaterThanOrEqual(2); // leaf + intermediate
    expect(new crypto.X509Certificate(chain).checkPrivateKey(crypto.createPrivateKey(fs.readFileSync(db.getSetting('tlsKeyPath')!)))).toBe(true);
    expect(readAcmeStatus(db).state).toBe('valid');
  });

  test('renews for changed names with the same account', async () => {
    const accountKey = fs.readFileSync(path.join(dir, 'acme-account.key'), 'utf8');
    configure(['files.example.com']);
    const manager = new AcmeManager(db);
    expect(manager.isDue()).toBe(true);
    await manager.issueNow();
    const issued = describeCertificate(fs.readFileSync(db.getSetting('tlsCertPath')!, 'utf8'));
    expect(issued.domains).toEqual(['files.example.com']);
    expect(issued.notAfter.getTime()).toBeGreaterThan(Date.now());
    expect(fs.readFileSync(path.join(dir, 'acme-account.key'), 'utf8')).toBe(accountKey);
    expect(readAcmeStatus(db).state).toBe('valid');
    // (not isDue() === false: Pebble's certificates last days, inside the 30-day
    // renewal window; acme.test.ts covers that with a 90-day certificate)
  });
});

if (!directory) {
  test('Pebble not configured (PEBBLE_DIRECTORY): skipped', () => undefined);
}
