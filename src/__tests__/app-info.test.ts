/**
 * Version and deployment for the Help & feedback dialog, and the GitHub issue
 * forms it opens: the link parameters must match the forms' field ids.
 */
import * as fs from 'fs';
import * as path from 'path';
import { appInfo, detectDeployment, RuntimeFacts } from '../app-info';

const yaml = require('js-yaml');
const ROOT = path.join(__dirname, '..', '..');
const form = (name: string) => yaml.load(fs.readFileSync(path.join(ROOT, '.github', 'ISSUE_TEMPLATE', name), 'utf8'));
const field = (f: any, id: string) => f.body.find((b: any) => b.id === id);

const facts = (over: Partial<RuntimeFacts>): RuntimeFacts => ({ platform: 'linux', env: {}, electron: false, fileExists: () => false, ...over });
const cases: Array<[string, Partial<RuntimeFacts>]> = [
  ['Desktop app (Windows)', { platform: 'win32', electron: true }],
  ['Desktop app (macOS)', { platform: 'darwin', electron: true }],
  ['Desktop app (Linux)', { electron: true }],
  ['Windows service', { platform: 'win32', electron: true, env: { ELECTRON_RUN_AS_NODE: '1', SLIGHTSFTP_CONTROL_PIPE: 'x' } }],
  ['Docker', { fileExists: f => f === '/.dockerenv' }],
  ['Docker', { env: { KUBERNETES_SERVICE_HOST: '10.0.0.1' } }],
  ['Headless (web-only.js / systemd)', {}],
];

test.each(cases)('detects %s, an option of the bug report form', (expected, over) => {
  expect(detectDeployment(facts(over))).toBe(expected);
  expect(field(form('bug_report.yml'), 'deployment').attributes.options).toContain(expected);
});

test('reports version, deployment and system, and nothing else', () => {
  expect(appInfo('1.2.3')).toEqual({ version: '1.2.3', deployment: expect.any(String), system: `${process.platform} ${process.arch}` });
});

test('the forms exist, are labelled, and have the fields the dialog fills in', () => {
  expect(form('bug_report.yml').labels).toEqual(['bug']);
  expect(form('feature_request.yml').labels).toEqual(['enhancement']);
  expect(form('question.yml').labels).toEqual(['question']);
  for (const name of ['bug_report.yml', 'question.yml']) expect(field(form(name), 'version').type).toBe('input');
});
