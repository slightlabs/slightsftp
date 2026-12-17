/**
 * prepare-release.test.ts — the version, changelog and file updates of automatic
 * releases (tools/prepare-release.js, .github/workflows/auto-release.yml).
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { parseCommit, nextVersion, updateChangelog, prepare } = require('../../tools/prepare-release.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const yaml = require('js-yaml');

const next = (...messages: string[]) => nextVersion('1.16.6', messages.map(parseCommit));

describe('next version', () => {
  test('patch by default, minor for feat, major for a breaking change', () => {
    expect(next('docs: typo')).toBe('1.16.7');
    expect(next('Bump the minor-and-patch group (#29)')).toBe('1.16.7');
    expect(next('fix: a', 'feat(cli): b')).toBe('1.17.0');
    expect(next('feat: a', 'fix!: b')).toBe('2.0.0');
    expect(next('fix: a\n\nBREAKING CHANGE: b')).toBe('2.0.0');
  });

  test('a merge commit counts by its pull request title', () => {
    expect(parseCommit('Merge pull request #40 from a/b\n\nfeat: new thing')).toEqual({ type: 'feat', breaking: false, text: 'new thing (#40)' });
  });
});

describe('changelog', () => {
  const old = '# Changelog\n\n## v1.0.0 — 2026-01-01\n\n- First\n';

  test('the Unreleased section becomes the release, word for word', () => {
    const text = old.replace('## v1', () => '## Unreleased\n\n### Fixed\n- Costs $& now\n\n## v1');
    expect(updateChangelog(text, '1.0.1', '2026-02-02', [parseCommit('fix: x')]))
      .toBe('# Changelog\n\n## v1.0.1 — 2026-02-02\n\n### Fixed\n- Costs $& now\n\n## v1.0.0 — 2026-01-01\n\n- First\n');
  });

  test('without one (or with an empty one), it is written from the commits', () => {
    const commits = ['feat: a (#1)', 'fix(x): b (#2)', 'Update c'].map(parseCommit);
    const expected = '# Changelog\n\n## v1.1.0 — 2026-02-02\n\n### Added\n- A (#1)\n\n### Fixed\n- B (#2)\n\n### Changed\n- Update c\n\n## v1.0.0 — 2026-01-01\n\n- First\n';
    expect(updateChangelog(old, '1.1.0', '2026-02-02', commits)).toBe(expected);
    expect(updateChangelog(old.replace('## v1', '## Unreleased\n\n## v1'), '1.1.0', '2026-02-02', commits)).toBe(expected);
  });
});

describe('prepare, in a git repository', () => {
  let dir: string;
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-release-'));
    fs.mkdirSync(path.join(dir, 'docs'));
    for (const f of ['package.json', 'package-lock.json', 'CHANGELOG.md', 'docs/index.html', 'docs/RELEASE.md']) {
      fs.copyFileSync(path.join(process.cwd(), f), path.join(dir, f));
    }
    // the real changelog may already have notes waiting for the next release
    fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), read('CHANGELOG.md').replace(/^## Unreleased\n[\s\S]*?(?=^## )/m, ''));
    const version = JSON.parse(read('package.json')).version;
    git('init', '-q', '-b', 'master');
    git('add', '.');
    git('commit', '-qm', 'start');
    git('tag', `v${version}`);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('nothing to release: no commits since the tag, or [skip release]', () => {
    expect(prepare(dir)).toBeNull();
    git('commit', '-q', '--allow-empty', '-m', 'ci: tidy [skip release]');
    expect(prepare(dir)).toBeNull();
    expect(git('status', '--porcelain')).toBe('');
  });

  test('[skip release] does not hold back the other changes of the week', () => {
    const old = JSON.parse(read('package.json')).version;
    git('commit', '-q', '--allow-empty', '-m', 'fix: a bug');
    git('commit', '-q', '--allow-empty', '-m', 'ci: tidy [skip release]');
    expect(prepare(dir, { dryRun: true })).toBe(nextVersion(old, [{ type: 'fix' }]));
  });

  test('updates every file that shows the version, and changes nothing else in them', () => {
    const old = JSON.parse(read('package.json')).version;
    git('commit', '-q', '--allow-empty', '-m', 'feat: something (#99)');
    const version = prepare(dir, { date: '2030-01-01' });
    expect(version).toBe(nextVersion(old, [{ type: 'feat' }]));
    expect(JSON.parse(read('package.json')).version).toBe(version);
    expect(JSON.parse(read('package-lock.json')).packages[''].version).toBe(version);
    expect(read('CHANGELOG.md')).toContain(`## v${version} — 2030-01-01\n\n### Added\n- Something (#99)\n`);
    expect(read('docs/index.html')).toContain(`Download v${version}`);
    expect(read('docs/RELEASE.md')).toContain(`SLightSFTP-${version}-setup.msi`);
    expect(git('diff', '--numstat', 'package.json', 'package-lock.json').trim().split('\n').map(l => l.split('\t').slice(0, 2)))
      .toEqual([['2', '2'], ['1', '1']]);
  });
});

test('the workflow releases weekly or by hand, from master, and only what passed CI', () => {
  const load = (f: string) => yaml.load(fs.readFileSync(path.join(process.cwd(), '.github/workflows', f), 'utf8'));
  const wf = load('auto-release.yml');
  expect(Object.keys(wf.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
  expect(wf.on.schedule).toEqual([{ cron: expect.stringMatching(/^\d+ \d+ \* \* 1$/) }]);
  expect(wf.jobs.release.if).toContain("github.ref == 'refs/heads/master'");
  const script = wf.jobs.release.steps.find((s: { id?: string }) => s.id === 'prepare').run;
  expect(script).toContain('--workflow ci.yml --branch master --event push --commit "$sha"');
  expect(script.indexOf('!= success')).toBeLessThan(script.indexOf('version="$(node tools/prepare-release.js)"'));
  expect(load('release.yml').on).toHaveProperty('workflow_dispatch');
});
