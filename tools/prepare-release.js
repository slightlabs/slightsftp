#!/usr/bin/env node
/**
 * Prepares the next release from the commits since the last version tag: picks
 * the version, then updates package.json, package-lock.json, CHANGELOG.md and
 * the version shown in docs/. Run by .github/workflows/auto-release.yml, which
 * commits and tags the result; docs/RELEASE.md describes the rules.
 *
 *   node tools/prepare-release.js [--dry-run]
 *
 * Prints the new version, or nothing when there is nothing to release.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const VERSIONED_DOCS = ['docs/index.html', 'docs/RELEASE.md'];
const SKIP = /\[skip release\]/i;

/** A commit on master as { type, breaking, text }; a merged pull request counts by its title. */
function parseCommit(message) {
  const lines = message.trim().split('\n');
  let subject = lines[0].trim();
  const merge = subject.match(/^Merge pull request (#\d+) /);
  if (merge) {
    const title = lines.slice(1).find(l => l.trim());
    if (title) subject = `${title.trim()} (${merge[1]})`;
  }
  const m = subject.match(/^([a-z]+)(?:\([^)]*\))?(!)?:\s+(.+)$/i);
  return {
    type: m ? m[1].toLowerCase() : '',
    breaking: Boolean(m && m[2]) || /^BREAKING[ -]CHANGE:/m.test(message),
    text: m ? m[3] : subject,
  };
}

/** Breaking change: major. `feat:`: minor. Anything else: patch. */
function nextVersion(current, commits) {
  const m = current.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) throw new Error(`Not a release version: ${current}`);
  const [major, minor, patch] = m.slice(1).map(Number);
  if (commits.some(c => c.breaking)) return `${major + 1}.0.0`;
  if (commits.some(c => c.type === 'feat')) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** Changelog text written from the commits, for when nobody filled in "Unreleased". */
function notesFromCommits(commits) {
  const groups = { Added: [], Fixed: [], Changed: [] };
  for (const c of commits) {
    const group = c.type === 'feat' ? 'Added' : c.type === 'fix' ? 'Fixed' : 'Changed';
    groups[group].push(`- ${c.text[0].toUpperCase()}${c.text.slice(1)}`);
  }
  return Object.entries(groups)
    .filter(([, items]) => items.length)
    .map(([name, items]) => `### ${name}\n${items.join('\n')}`)
    .join('\n\n');
}

/** Turns "## Unreleased" into the section of `version`, or adds a section from the commits. */
function updateChangelog(changelog, version, date, commits) {
  const unreleased = changelog.match(/^## \[?Unreleased\]?[^\n]*\n([\s\S]*?)(?=^## |$(?![\s\S]))/im);
  const written = unreleased ? unreleased[1].trim() : '';
  const rest = unreleased ? changelog.replace(unreleased[0], () => '') : changelog;
  const section = `## v${version} — ${date}\n\n${written || notesFromCommits(commits)}\n\n`;
  const at = rest.search(/^## /m);
  return at < 0 ? `${rest.trimEnd()}\n\n${section}` : rest.slice(0, at) + section + rest.slice(at);
}

function prepare(root, { dryRun = false, date = new Date().toISOString().slice(0, 10) } = {}) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const file = rel => path.join(root, rel);

  const tag = git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', '--exclude', '*-*').trim();
  // first parents only: one entry per merged pull request, not its work-in-progress commits
  const messages = git('log', '--first-parent', '--reverse', '-z', '--format=%B', `${tag}..HEAD`)
    .split('\0').filter(m => m.trim());
  // "[skip release]" changes are no reason for a release; they go out with the next one
  if (messages.every(m => SKIP.test(m))) return null;
  const commits = messages.map(parseCommit);

  const current = tag.slice(1);
  const version = nextVersion(current, commits);
  if (dryRun) return version;

  const pkg = JSON.parse(fs.readFileSync(file('package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(file('package-lock.json'), 'utf8'));
  pkg.version = lock.version = lock.packages[''].version = version;
  fs.writeFileSync(file('package.json'), JSON.stringify(pkg, null, 2) + '\n');
  fs.writeFileSync(file('package-lock.json'), JSON.stringify(lock, null, 2) + '\n');

  const changelog = fs.readFileSync(file('CHANGELOG.md'), 'utf8');
  fs.writeFileSync(file('CHANGELOG.md'), updateChangelog(changelog, version, date, commits));
  for (const doc of VERSIONED_DOCS) {
    const text = fs.readFileSync(file(doc), 'utf8');
    fs.writeFileSync(file(doc), text.split(current).join(version));
  }
  return version;
}

if (require.main === module) {
  const version = prepare(process.cwd(), { dryRun: process.argv.includes('--dry-run') });
  if (version) console.log(version);
}
module.exports = { parseCommit, nextVersion, notesFromCommits, updateChangelog, prepare };
