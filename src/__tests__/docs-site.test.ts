/**
 * The website (docs/, served by GitHub Pages at slightsftp.download): every
 * internal link, anchor and image resolves; each page has the metadata search
 * engines and link previews use; all pages load the same stylesheet version (a
 * stale cached stylesheet broke the home page once); the sitemap matches the
 * pages; and the README's links into the site point at pages that exist.
 */
import * as fs from 'fs';
import * as path from 'path';

const DOCS = path.join(__dirname, '..', '..', 'docs');
const SITE = 'https://slightsftp.download';

function htmlPages(dir = DOCS): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'images' || e.name === 'css' ? [] : htmlPages(full);
    return e.name.endsWith('.html') ? [path.relative(DOCS, full).split(path.sep).join('/')] : [];
  });
}

const pages = htmlPages();
const read = (page: string) => fs.readFileSync(path.join(DOCS, page), 'utf8');
const ids = (html: string) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]));
const attr = (html: string, name: string) => [...html.matchAll(new RegExp(`\\s${name}="([^"]+)"`, 'g'))].map(m => m[1]);

/** a site-relative target, or null for external links */
function resolveTarget(fromPage: string, href: string): { file: string; anchor?: string } | null {
  if (/^(https?:|mailto:|data:)/.test(href)) {
    if (!href.startsWith(SITE)) return null;
    href = href.slice(SITE.length) || '/';
  }
  const [rawPath, anchor] = href.split('#');
  const clean = rawPath.split('?')[0];
  let file: string;
  if (clean === '') file = fromPage;
  else if (clean.startsWith('/')) file = clean.slice(1);
  else file = path.posix.normalize(path.posix.join(path.posix.dirname(fromPage), clean));
  if (file === '' || file.endsWith('/')) file += 'index.html';
  return { file, anchor };
}

describe('website (docs/)', () => {
  test('has the pages the README and the navigation point to', () => {
    for (const p of ['index.html', 'compare.html', 'guides/index.html', 'guides/windows-sftp-server.html',
      'guides/share-files-with-clients.html', 'guides/microsoft-365-google-sign-in.html',
      'guides/linux-sftp-server-docker.html', 'guides/sftp-to-s3-azure.html', '404.html']) {
      expect(pages).toContain(p);
    }
  });

  test.each(pages)('%s: every internal link, anchor and image resolves', page => {
    const html = read(page);
    const broken: string[] = [];
    for (const href of [...attr(html, 'href'), ...attr(html, 'src')]) {
      const target = resolveTarget(page, href);
      if (!target) continue;
      const file = path.join(DOCS, target.file);
      if (!fs.existsSync(file)) { broken.push(`${href} (no ${target.file})`); continue; }
      if (target.anchor && target.file.endsWith('.html') && !ids(fs.readFileSync(file, 'utf8')).has(target.anchor)) {
        broken.push(`${href} (no #${target.anchor} in ${target.file})`);
      }
    }
    expect(broken).toEqual([]);
  });

  test.each(pages.filter(p => p !== '404.html'))('%s: title, description, canonical URL and link preview', page => {
    const html = read(page);
    const title = /<title>([^<]+)<\/title>/.exec(html)?.[1];
    expect(title && title.length).toBeGreaterThan(5);
    const desc = /<meta name="description" content="([^"]+)"/.exec(html)?.[1] || '';
    expect(desc.length).toBeGreaterThan(50);
    expect(desc.length).toBeLessThanOrEqual(200); // search results cut longer ones
    const canonical = /<link rel="canonical" href="([^"]+)"/.exec(html)?.[1];
    expect(canonical).toBe(`${SITE}/${page.replace(/(^|\/)index\.html$/, '$1')}`);
    const image = /<meta property="og:image" content="([^"]+)"/.exec(html)?.[1] || '';
    expect(fs.existsSync(path.join(DOCS, image.replace(`${SITE}/`, '')))).toBe(true);
  });

  test('pages about other products say we are not affiliated, and copyright years match LICENSE', () => {
    for (const p of ['compare.html', 'guides/filezilla-server-alternative.html']) expect(read(p)).toContain('not affiliated with');
    const [, from, to] = /Copyright \(c\) (\d{4})-(\d{4})/.exec(fs.readFileSync(path.join(DOCS, '..', 'LICENSE'), 'utf8'))!;
    for (const p of pages) expect(read(p)).toContain(`&copy; ${from}–${to} SLightSFTP`);
  });

  test('every page loads the same stylesheet version', () => {
    const versions = new Set(pages.map(p => /href="(?:\.\.\/)*css\/styles\.css(\?v=[^"]*)?"/.exec(read(p))?.[1]));
    expect([...versions]).toHaveLength(1);
    expect([...versions][0]).toMatch(/^\?v=./); // versioned, so browsers fetch a changed stylesheet
  });

  test('every page has the same navigation', () => {
    const navOf = (p: string) => (/<ul class="nav-links">([\s\S]*?)<\/ul>/.exec(read(p))?.[1] || '')
      .replace(/href="(\.\.\/)*/g, 'href="').replace(/href="index\.html#/g, 'href="#').replace(/\s+/g, ' ');
    const reference = navOf('compare.html');
    expect(reference).toContain('Guides');
    for (const p of pages) expect([p, navOf(p)]).toEqual([p, reference]);
  });

  test('the sitemap lists every page (except 404) and nothing else; robots.txt points to it', () => {
    const sitemap = fs.readFileSync(path.join(DOCS, 'sitemap.xml'), 'utf8');
    const listed = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => resolveTarget('index.html', m[1])!.file).sort();
    expect(listed).toEqual(pages.filter(p => p !== '404.html').sort());
    expect(fs.readFileSync(path.join(DOCS, 'robots.txt'), 'utf8')).toContain(`Sitemap: ${SITE}/sitemap.xml`);
  });

  test("the README's links into the site and its images exist", () => {
    const readme = fs.readFileSync(path.join(DOCS, '..', 'README.md'), 'utf8');
    const siteLinks = [...readme.matchAll(/https:\/\/slightsftp\.download\/[^\s)]*/g)].map(m => m[0]);
    expect(siteLinks.length).toBeGreaterThan(2);
    for (const link of siteLinks) {
      const t = resolveTarget('index.html', link)!;
      expect([link, fs.existsSync(path.join(DOCS, t.file))]).toEqual([link, true]);
      if (t.anchor) expect([link, ids(read(t.file)).has(t.anchor)]).toEqual([link, true]);
    }
    for (const img of [...readme.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map(m => m[1]).filter(s => !s.startsWith('http'))) {
      expect([img, fs.existsSync(path.join(DOCS, '..', img))]).toEqual([img, true]);
    }
  });
});
