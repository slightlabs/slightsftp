/**
 * What this server is: version and how it runs. The dashboard's "Help &
 * feedback" dialog fills these into the GitHub forms, so it must not contain
 * anything that identifies the server (host names, addresses, paths, users).
 */
import * as fs from 'fs';
import { CONTROL_PIPE_ENV } from './control-pipe';

export interface AppInfo {
  version: string;
  /** one of the "How do you run it?" options of .github/ISSUE_TEMPLATE/bug_report.yml */
  deployment: string;
  /** operating system and processor, e.g. "linux x64" */
  system: string;
}

export interface RuntimeFacts {
  platform: string;
  env: NodeJS.ProcessEnv;
  electron: boolean;
  fileExists: (file: string) => boolean;
}

const DESKTOP: Record<string, string> = {
  win32: 'Desktop app (Windows)',
  darwin: 'Desktop app (macOS)',
};

export function detectDeployment(facts: RuntimeFacts): string {
  const { platform, env, electron, fileExists } = facts;
  // the service runs the desktop app's executable as plain Node.js (windows-service.ts)
  if (electron && env.ELECTRON_RUN_AS_NODE !== '1') return DESKTOP[platform] || 'Desktop app (Linux)';
  if (platform === 'win32' && env[CONTROL_PIPE_ENV]) return 'Windows service';
  if (fileExists('/.dockerenv') || fileExists('/run/.containerenv') || env.KUBERNETES_SERVICE_HOST) return 'Docker';
  return 'Headless (web-only.js / systemd)';
}

export function appInfo(version: string): AppInfo {
  return {
    version,
    deployment: detectDeployment({
      platform: process.platform,
      env: process.env,
      electron: Boolean(process.versions.electron),
      fileExists: fs.existsSync,
    }),
    system: `${process.platform} ${process.arch}`,
  };
}
