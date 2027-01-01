/**
 * msi-privacy.test.ts — the privacy page of the Windows installer
 * (tools/msi-privacy.js), applied to the WiX template electron-builder really uses.
 */
import * as fs from 'fs';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { addPrivacyPage } = require('../../tools/msi-privacy.js');

const ROOT = path.join(__dirname, '..', '..');
const template = fs.readFileSync(path.join(ROOT, 'node_modules/app-builder-lib/templates/msi/template.xml'), 'utf8');

test('the page sits between the welcome and install scope pages, in both directions', () => {
  const wxs = addPrivacyPage(template);
  expect(wxs).toContain('<Publish Dialog="WelcomeDlg" Control="Next" Event="NewDialog" Value="PrivacyDlg"');
  expect(wxs).toContain('<Publish Dialog="InstallScopeDlg" Control="Back" Event="NewDialog" Value="PrivacyDlg"');
  const dialog = /<Dialog Id="PrivacyDlg"[\s\S]*?<\/Dialog>/.exec(wxs)![0];
  expect(dialog).toContain('Value="InstallScopeDlg"');
  expect(dialog).toContain('Value="WelcomeDlg"');
});

test('it names the update check, the way to turn it off, and a policy page that exists', () => {
  const wxs = addPrivacyPage(template);
  expect(wxs).toContain('GitHub');
  expect(wxs).toContain('SLIGHTSFTP_NO_UPDATE_CHECK');
  expect(fs.readFileSync(path.join(ROOT, 'src/update-check.ts'), 'utf8')).toContain("SLIGHTSFTP_NO_UPDATE_CHECK === '1'");
  expect(wxs).toContain('https://slightsftp.download/privacy.html');
  expect(fs.readFileSync(path.join(ROOT, 'docs/privacy.html'), 'utf8')).toContain('SLIGHTSFTP_NO_UPDATE_CHECK');
  // installers up to v1.23.0 link here
  expect(fs.readFileSync(path.join(ROOT, 'docs/code-signing.html'), 'utf8')).toContain('id="privacy"');
});

test('the build fails, rather than leaving the page out, when the template changes', () => {
  expect(() => addPrivacyPage(template.replace('WixUI_InstallDir', 'WixUI_Other'))).toThrow(/template/);
  expect(() => addPrivacyPage(addPrivacyPage(template))).toThrow(/template/);
});

test('package.json runs it for the installer', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  expect(pkg.build.msiProjectCreated).toBe('./tools/msi-privacy.js');
});
