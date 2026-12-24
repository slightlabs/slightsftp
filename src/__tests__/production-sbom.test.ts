/** The software list each release needs: written from the lockfile, whatever versions the build tools are pinned to. */
import { execFileSync } from 'child_process';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');

test('the SBOM can be written and lists what ships, without the build tools', () => {
  const out = execFileSync(process.execPath, ['tools/production-sbom.js'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  const sbom = JSON.parse(out);
  const names = sbom.components.map((c: { name: string }) => c.name);
  expect(sbom.metadata.component.name).toBe('slightsftp');
  expect(names).toEqual(expect.arrayContaining(['ssh2', 'express', 'ftp-srv']));
  const express = sbom.components.find((c: { name: string }) => c.name === 'express');
  expect(express.licenses).toBeTruthy();
  expect(express.hashes).toBeTruthy();
  for (const tool of ['electron-builder', 'jest', 'typescript']) expect(names).not.toContain(tool);
}, 60_000);
