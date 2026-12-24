/**
 * The release workflow's safety nets: the check of what was published
 * (tools/check-published.js), and the second way to a Mac build when GitHub
 * has no Apple Silicon machine.
 */
import * as fs from 'fs';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { checkPublished } = require('../../tools/check-published.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const yaml = require('js-yaml');

type Reply = { status?: number; body?: string; headers?: Record<string, string> };

const ARM = 'b'.repeat(64);
const INTEL = 'c'.repeat(64);
const FILES = ['SLightSFTP-2.0.0-setup.msi', 'SLightSFTP-2.0.0-arm64.dmg', 'SLightSFTP-2.0.0-x64.dmg', 'SLightSFTP-2.0.0.AppImage', 'slightsftp_2.0.0_amd64.deb'];
const SUMS = [`${'a'.repeat(64)}  ${FILES[0]}`, `${ARM}  ${FILES[1]}`, `${INTEL}  ${FILES[2]}`, `${'d'.repeat(64)}  ${FILES[3]}`, `${'e'.repeat(64)}  ${FILES[4]}`].join('\n');
const RELEASE = 'https://github.com/slightlabs/slightsftp/releases/download/v2.0.0';
const IMAGE = 'https://ghcr.io/v2/slightlabs/slightsftp/manifests';
const index = (...archs: string[]) => JSON.stringify({ manifests: archs.map(architecture => ({ platform: { architecture } })) });
const cask = (version: string, arm = ARM) => `cask "slightsftp" do\n  version "${version}"\n  sha256 arm:   "${arm}",\n         intel: "${INTEL}"\nend\n`;

const good = (): Record<string, Reply> => ({
  [`${RELEASE}/SHA256SUMS`]: { body: SUMS },
  ...Object.fromEntries(FILES.map(f => [`${RELEASE}/${f}`, {}])),
  'https://ghcr.io/token?scope=repository:slightlabs/slightsftp:pull': { body: '{"token":"t"}' },
  [`${IMAGE}/2.0.0`]: { body: index('amd64', 'arm64'), headers: { 'docker-content-digest': 'sha256:1' } },
  [`${IMAGE}/latest`]: { body: index('amd64', 'arm64'), headers: { 'docker-content-digest': 'sha256:1' } },
  'https://api.github.com/repos/slightlabs/homebrew-slightsftp/contents/Casks/slightsftp.rb': { body: cask('2.0.0') },
});

async function run(changes: Record<string, Reply> = {}, options = {}) {
  const replies = { ...good(), ...changes };
  const asked: Array<{ url: string; authorization?: string }> = [];
  const fetch = async (url: string, init: { headers?: Record<string, string> } = {}) => {
    asked.push({ url, authorization: init.headers?.authorization });
    const { status = 200, body = '', headers } = replies[url] ?? { status: 404 };
    return new Response(body, { status, headers });
  };
  const results: Array<{ name: string; ok: boolean; message: string }> = await checkPublished('2.0.0', { fetch, tries: 1, waitMs: 1, ...options });
  return { asked, failed: results.filter(r => !r.ok).map(r => `${r.name}: ${r.message}`) };
}

describe('check-published', () => {
  test('a complete release passes; the GitHub token goes to api.github.com only', async () => {
    const { failed, asked } = await run({}, { token: 'secret' });
    expect(failed).toEqual([]);
    expect(asked.filter(a => a.authorization?.includes('secret')).map(a => new URL(a.url).host)).toEqual(['api.github.com']);
  });

  const TOKEN_URL = 'https://ghcr.io/token?scope=repository:slightlabs/slightsftp:pull';
  const CASK_URL = 'https://api.github.com/repos/slightlabs/homebrew-slightsftp/contents/Casks/slightsftp.rb';
  test.each<[string, Record<string, Reply>, RegExp]>([
    ['a private Docker image', { [TOKEN_URL]: { status: 401, body: '{}' } }, /^Docker image: .*without signing in/],
    ['a Docker image without ARM', { [`${IMAGE}/2.0.0`]: { body: index('amd64') } }, /^Docker image: 2\.0\.0 has no image for arm64/],
    ['latest left at another version', { [`${IMAGE}/latest`]: { body: index('amd64', 'arm64'), headers: { 'docker-content-digest': 'sha256:0' } } }, /^Docker image: latest is not 2\.0\.0/],
    ['a tap left behind', { [CASK_URL]: { body: cask('1.9.0') } }, /^Homebrew: the tap offers 1\.9\.0/],
    ['a tap with a wrong checksum', { [CASK_URL]: { body: cask('2.0.0', 'f'.repeat(64)) } }, /^Homebrew: .*checksum for arm64/],
    ['an installer that is not there', { [`${RELEASE}/${FILES[0]}`]: { status: 404 } }, /^Installers: HTTP 404 .*setup\.msi/],
    ['a release without a Mac installer', { [`${RELEASE}/SHA256SUMS`]: { body: SUMS.split('\n').filter(l => !l.includes('arm64.dmg')).join('\n') } }, /Installers: SHA256SUMS lists no -arm64\.dmg/],
  ])('%s is reported', async (_what, changes, message) => {
    expect((await run(changes)).failed.join('\n')).toMatch(new RegExp(message.source, 'm'));
  });

  test('what shows up a moment later is not a failure', async () => {
    let calls = 0;
    const replies = good();
    const fetch = async (url: string) => {
      if (url === CASK_URL && ++calls < 3) return new Response(cask('1.9.0'));
      const { body = '', headers } = replies[url];
      return new Response(body, { headers });
    };
    const results = await checkPublished('2.0.0', { fetch, tries: 3, waitMs: 1 });
    expect(results.every((r: { ok: boolean }) => r.ok)).toBe(true);
  });
});

describe('release workflow', () => {
  const read = (name: string) => fs.readFileSync(path.join(process.cwd(), '.github/workflows', name), 'utf8');
  const { jobs } = yaml.load(read('release.yml'));

  test('an Intel Mac builds the same installers, only when GitHub had no Apple Silicon machine', () => {
    expect(jobs['build-mac-intel'].if).toContain("needs.build-mac.result == 'cancelled'");
    expect(jobs['build-mac-intel'].steps).toEqual(jobs['build-mac'].steps);
    expect(jobs['build-mac'].steps).toEqual(jobs.build.steps);
    expect(jobs.release.needs).toEqual(expect.arrayContaining(['build', 'build-mac', 'build-mac-intel']));
  });

  test('nothing after the release is skipped because one Mac job was', () => {
    // GitHub skips a job when any job before it, however far back, was skipped or cancelled
    for (const name of ['release', 'winget', 'homebrew', 'website', 'published']) expect([name, jobs[name].if]).toEqual([name, expect.stringContaining('always()')]);
    for (const name of ['winget', 'homebrew', 'website', 'published']) expect(jobs[name].if).toContain("needs.release.result == 'success'");
  });

  test('the auto-release waits for the jobs by the names they have', () => {
    const auto = read('auto-release.yml');
    expect(auto).toContain(`select(.name == "${jobs.published.name}")`);
    const macJobs = new RegExp(auto.match(/grep -vE '([^']+)'/)![1]);
    for (const name of ['build-mac', 'build-mac-intel']) {
      expect(`${jobs[name].name}: cancelled`).toMatch(macJobs);
      expect(`${jobs[name].name}: failure`).not.toMatch(macJobs);
    }
    expect('build (windows-latest): cancelled').not.toMatch(macJobs);
  });
});
