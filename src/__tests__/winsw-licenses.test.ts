/** The licences shipped next to WinSW.exe name everything inside it, for the version we download. */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');

test('the notices match the pinned WinSW version and cover its built-in libraries', () => {
  const notices = fs.readFileSync(path.join(ROOT, 'packaging/winsw/LICENSES.txt'), 'utf8');
  const version = /VERSION = 'v([\d.]+)'/.exec(fs.readFileSync(path.join(ROOT, 'tools/fetch-winsw.js'), 'utf8'))![1];
  expect(notices).toContain(`WinSW ${version} `);
  for (const text of ['Kohsuke Kawaguchi', 'Antoine Aubry', 'Apache log4net', 'Apache License']) expect(notices).toContain(text);
});
