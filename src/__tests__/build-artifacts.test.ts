import * as fs from 'fs';
import { DASHBOARD_SCRIPTS } from './helpers/gui-sources';
import * as path from 'path';

describe('Build Artifact Contracts', () => {
  const packageJsonPath = path.join(process.cwd(), 'package.json');

  test('build script copies required GUI assets to dist', () => {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const buildScript: string = pkg?.scripts?.build || '';
    expect(buildScript).toBe('tsc && node tools/copy-static.js');

    // every GUI page and browser script is copied next to the compiled code
    const copier = fs.readFileSync(path.join(process.cwd(), 'tools', 'copy-static.js'), 'utf8');
    for (const file of ['index.html', 'login.html', 'admin.html', 'portal.html', 'share.html', 'renderer.js', 'web-shim.js']) {
      expect(copier).toContain(`['src/${file}', '${file}']`);
    }
    expect(copier).toContain("['assets/icon.png', 'assets/icon.png']");
    expect(copier).toContain("['assets/icon.svg', 'assets/icon.svg']");
  });

  test('packaging config includes all GUI source files', () => {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const files: string[] = pkg?.build?.files || [];

    expect(files).toContain('src/index.html');
    expect(files).toContain('src/login.html');
    expect(files).toContain('src/admin.html');
    expect(files).toContain('src/renderer.js');
    expect(files).toContain('src/gui/*.js');
  });

  test('the dashboard page loads every panel script, before renderer.js', () => {
    const panels = fs.readdirSync(path.join(process.cwd(), 'src', 'gui')).map(f => `gui/${f}`);
    expect(DASHBOARD_SCRIPTS.at(-1)).toBe('renderer.js');
    expect(DASHBOARD_SCRIPTS.slice(0, -1).sort()).toEqual(panels.sort());
  });
});

describe('App icon', () => {
  const root = process.cwd();
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  test('the Linux packages ship the icon in sizes the hicolor theme looks up', () => {
    // hicolor has no 1024x1024 folder: an icon only in that size shows as a generic gear
    expect(pkg.build.linux.icon).toBe('build/icons');
    for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
      const file = path.join(root, 'build', 'icons', `${size}x${size}.png`);
      const png = fs.readFileSync(file);
      expect(png.readUInt32BE(16)).toBe(size); // IHDR width
      expect(png.readUInt32BE(20)).toBe(size); // IHDR height
    }
  });

  test('every icon file is generated from assets/icon.svg and present', () => {
    expect(fs.readFileSync(path.join(root, 'assets', 'icon.svg'), 'utf8')).toContain('<svg');
    // the Windows installer icon is committed, not built in CI
    expect(pkg.build.win.icon).toBe('build/icon.ico');
    for (const ico of ['build/icon.ico', 'assets/icon.ico']) {
      const buf = fs.readFileSync(path.join(root, ico));
      expect(buf.readUInt16LE(2)).toBe(1); // ICO type
      expect(buf.readUInt16LE(4)).toBeGreaterThanOrEqual(5); // 16..256 px
    }
    const big = fs.readFileSync(path.join(root, 'assets', 'icon.png'));
    expect(big.readUInt32BE(16)).toBe(1024);
    // the website uses the same drawing
    expect(fs.readFileSync(path.join(root, 'docs', 'icon.svg'), 'utf8'))
      .toBe(fs.readFileSync(path.join(root, 'assets', 'icon.svg'), 'utf8'));
    // the old raster sources and scripts are gone
    for (const old of ['assets/icon-source.png', 'build/icon-source.png', 'tools/convert-icon.js', 'tools/setup-icon.ps1']) {
      expect(fs.existsSync(path.join(root, old))).toBe(false);
    }
  });

  test('every GUI page has the favicon', () => {
    for (const page of ['index.html', 'login.html', 'portal.html', 'share.html']) {
      expect(fs.readFileSync(path.join(root, 'src', page), 'utf8')).toContain('<link rel="icon" href="/assets/icon.svg"');
    }
  });

  test('the running window is linked to the launcher entry', () => {
    expect(pkg.desktopName).toBe('slightsftp.desktop');
    expect(pkg.build.linux.syncDesktopName).toBe(true);
  });

  test('the GUI loads the icon from dist/assets, which is inside the packaged app', () => {
    // ../assets resolves outside dist/ and is missing from app.asar
    for (const file of ['src/main.ts', 'src/web-server.ts', 'src/login.html']) {
      expect(fs.readFileSync(path.join(root, file), 'utf8')).not.toContain('../assets');
    }
    expect(fs.readFileSync(path.join(root, 'src', 'login.html'), 'utf8')).toContain('src="assets/icon.png"');
  });

  test('the sign-in page hides the SSO button when SSO is off', () => {
    // .btn-sso sets display: block, which beats the hidden attribute without this rule
    const html = fs.readFileSync(path.join(root, 'src', 'login.html'), 'utf8');
    expect(html).toMatch(/\.btn-sso\[hidden\][^{]*\{\s*display:\s*none/);
  });
});

describe('Release contents', () => {
  const root = process.cwd();
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  test('developer tools live outside src/, so they are never compiled into dist/ or packaged', () => {
    const shipped = fs.readdirSync(path.join(root, 'src')).filter(f => f.endsWith('.ts'));
    const devTools = shipped.filter(f => /^(test-|setup-test|fix-|server-only)/.test(f));
    expect(devTools).toEqual([]);
    // nothing in the shipped code resets an account to the default password
    for (const file of shipped) {
      const source = fs.readFileSync(path.join(root, 'src', file), 'utf8');
      expect(source).not.toMatch(/password:\s*['"]admin123['"]/);
    }
  });

  test('the build starts from an empty dist/ and packages no type declarations', () => {
    expect(pkg.scripts.prebuild).toContain("rmSync('dist'");
    expect(pkg.build.files).toEqual(expect.arrayContaining(['!dist/**/*.d.ts', '!dist/**/*.d.ts.map']));
    expect(pkg.build.files.some((f: string) => f.startsWith('tools') || f.startsWith('dist-tools'))).toBe(false);
  });

  test('the Docker image copies only the compiled app', () => {
    const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
    const stages = dockerfile.split(/^FROM /m);
    // the image itself: no developer tools
    expect(stages[stages.length - 1]).not.toMatch(/COPY\s+tools/);
    // the build stage needs only the script that copies the GUI files into dist/
    expect(dockerfile.match(/COPY\s+tools\S*/g)).toEqual(['COPY tools/copy-static.js']);
    expect(dockerfile).toMatch(/COPY src \.\/src/);
  });
});
