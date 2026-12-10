/**
 * File portal: search, ZIP downloads and previews, against a real WebServer and
 * real files. What a user may not list or read must not come out any other way.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import request from 'supertest';
import { DatabaseManager } from '../database';
import { ServerManager } from '../server-manager';
import { WebServer } from '../web-server';
import { TEXT_PREVIEW_BYTES, ZipDownloads, previewType } from '../portal-files';
import { startFakeS3 } from './helpers/fake-s3';
import { getFreePort, makeTempDir, removeDir, FULL_VPATH_PERMS } from './helpers/test-env';

jest.setTimeout(30000);

/** name -> content, from a ZIP's central directory */
function unzip(zip: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = zip.readUInt32LE(zip.length - 22 + 16);
  while (zip.readUInt32LE(at) === 0x02014b50) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const [nameLen, extraLen, commentLen] = [28, 30, 32].map(o => zip.readUInt16LE(at + o));
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + size);
    out[zip.toString('utf8', at + 46, at + 46 + nameLen)] = (method === 8 ? zlib.inflateRawSync(body) : body).toString('utf8');
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

describe('portal search, ZIP downloads and previews', () => {
  let dir: string;
  let home: string;
  let db: DatabaseManager;
  let web: WebServer;
  let base: string;
  let pat: ReturnType<typeof request.agent>;

  const signIn = async (username: string) => {
    const agent = request.agent(base);
    await agent.post('/portal/api/login').send({ username, password: 'Portal-Pass1' }).expect(200);
    return agent;
  };
  const write = (file: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const binary = (req: request.Test) => req.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', c => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  const zipOf = async (agent: typeof pat, folder: string, names: string[]) => {
    const { body } = await agent.post('/portal/api/zip').send({ path: folder, names }).expect(201);
    return binary(agent.get(`/portal/api/zip/${body.id}`)).expect(200);
  };
  const search = async (agent: typeof pat, folder: string, q: string) =>
    (await agent.get('/portal/api/search').query({ path: folder, q }).expect(200)).body;
  const lastActivities = () => db.getRecentActivities(undefined, 50);

  beforeAll(async () => {
    dir = makeTempDir('portalfiles');
    home = path.join(dir, 'home');
    write(path.join(home, 'readme.txt'), 'hello');
    write(path.join(home, 'docs', 'Invoice March.pdf'), 'march');
    write(path.join(home, 'docs', 'deep', 'invoice april.pdf'), 'april');
    fs.mkdirSync(path.join(home, 'docs', 'empty'));
    write(path.join(home, 'page.html'), '<script>alert(1)</script>');
    write(path.join(home, 'logo.svg'), '<svg onload="alert(1)"/>');
    write(path.join(home, 'photo.png'), 'PNGDATA-0123456789');
    write(path.join(home, 'big.log'), 'x'.repeat(TEXT_PREVIEW_BYTES + 10));
    write(path.join(home, 'hidden', 'should-not-appear.txt'), 'shadowed by the mapping');
    write(path.join(dir, 'secret', 'secret-plan.txt'), 'SECRET');
    write(path.join(dir, 'noread', 'listed-only.txt'), 'NOREAD');
    fs.symlinkSync(path.join(dir, 'secret'), path.join(home, 'escape'));
    fs.symlinkSync(path.join(home, 'docs'), path.join(home, 'docs', 'loop'));

    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    const patId = db.createUser({ username: 'pat', password: 'Portal-Pass1', passwordEnabled: true, guiEnabled: false, portalEnabled: true });
    db.addVirtualPath({ userId: patId, virtualPath: '/', localPath: home, ...FULL_VPATH_PERMS });
    // listable but not readable, over a real folder of the same name
    db.addVirtualPath({ userId: patId, virtualPath: '/hidden', localPath: path.join(dir, 'noread'), canRead: false, canList: true, canWrite: false });
    const shallow = db.createUser({ username: 'shallow', password: 'Portal-Pass1', passwordEnabled: true, guiEnabled: false, portalEnabled: true });
    db.addVirtualPath({ userId: shallow, virtualPath: '/', localPath: home, ...FULL_VPATH_PERMS, applyToSubdirs: false });
    const nested = db.createUser({ username: 'nested', password: 'Portal-Pass1', passwordEnabled: true, guiEnabled: false, portalEnabled: true });
    db.addVirtualPath({ userId: nested, virtualPath: '/a/b', localPath: path.join(home, 'docs'), ...FULL_VPATH_PERMS });

    const port = await getFreePort();
    web = new WebServer(db, new ServerManager(db), port);
    await web.start();
    base = `http://127.0.0.1:${port}`;
    pat = await signIn('pat');
  });

  afterAll(async () => {
    await web.stop();
    db.close();
    removeDir(dir);
  });

  test('all of it needs a session', async () => {
    await request(base).get('/portal/api/search?path=/&q=x').expect(401);
    await request(base).post('/portal/api/zip').send({ path: '/', names: ['readme.txt'] }).expect(401);
    await request(base).get('/portal/api/preview?path=/readme.txt').expect(401);
  });

  describe('search', () => {
    test('finds names in this folder and below, in any case and word order', async () => {
      const found = await search(pat, '/', 'MARCH invoice');
      expect(found.files).toMatchObject([{ name: 'docs/Invoice March.pdf', type: 'file', size: 5, permissions: { canRead: true, canDelete: true } }]);
      expect((await search(pat, '/', 'invoice')).files.map((f: any) => f.name).sort()).toEqual(['docs/Invoice March.pdf', 'docs/deep/invoice april.pdf']);
      expect((await search(pat, '/docs/deep', 'invoice')).files.map((f: any) => f.name)).toEqual(['invoice april.pdf']);
    });

    test('does not leave the user\'s folders, nor show files a mapping covers', async () => {
      expect((await search(pat, '/', 'secret')).files).toEqual([]);
      expect((await search(pat, '/', 'should-not')).files).toEqual([]);
      await pat.get('/portal/api/search').query({ path: '/..', q: 'secret' }).expect(403);
    });

    test('results carry the permissions of their own folder', async () => {
      const [file] = (await search(pat, '/', 'listed-only')).files;
      expect(file).toMatchObject({ name: 'hidden/listed-only.txt', permissions: { canRead: false, canDelete: false } });
    });

    test('a mapping without subfolders is searched only at its top', async () => {
      expect((await search(await signIn('shallow'), '/', 'invoice')).files).toEqual([]);
    });

    test('goes through folders that only lead to a mapping', async () => {
      expect((await search(await signIn('nested'), '/', 'march')).files.map((f: any) => f.name)).toEqual(['a/b/Invoice March.pdf']);
    });

    test('needs something to look for', async () => {
      await pat.get('/portal/api/search').query({ path: '/', q: '  ' }).expect(400);
    });
  });

  describe('ZIP download', () => {
    test('several files and folders, with everything in them', async () => {
      const res = await zipOf(pat, '/', ['readme.txt', 'docs']);
      expect(res.headers['content-type']).toBe('application/zip');
      expect(res.headers['content-disposition']).toContain('files.zip');
      expect(unzip(res.body)).toEqual({
        'readme.txt': 'hello', 'docs/': '', 'docs/Invoice March.pdf': 'march', 'docs/deep/': '',
        'docs/deep/invoice april.pdf': 'april', 'docs/empty/': '', 'docs/loop/': '',
      });
    });

    test('one folder names the archive; paths start at the folder shown', async () => {
      const res = await zipOf(pat, '/docs', ['deep']);
      expect(res.headers['content-disposition']).toContain('deep.zip');
      expect(Object.keys(unzip(res.body)).sort()).toEqual(['deep/', 'deep/invoice april.pdf']);
    });

    test('each file is logged as a download', async () => {
      await zipOf(pat, '/', ['docs']);
      const logged = lastActivities().filter(a => a.action === 'PORTAL_DOWNLOAD').map(a => a.path);
      expect(logged).toEqual(expect.arrayContaining(['/docs/Invoice March.pdf', '/docs/deep/invoice april.pdf']));
    });

    test('leaves out files the user may not read', async () => {
      write(path.join(home, 'mix', 'ok.txt'), 'ok');
      fs.symlinkSync(path.join(dir, 'secret', 'secret-plan.txt'), path.join(home, 'mix', 'link.txt'));
      expect(unzip((await zipOf(pat, '/', ['mix'])).body)).toEqual({ 'mix/': '', 'mix/ok.txt': 'ok' });
      const none = await pat.post('/portal/api/zip').send({ path: '/', names: ['hidden'] }).expect(400);
      expect(none.body.error).toMatch(/no files/i);
      await pat.post('/portal/api/zip').send({ path: '/hidden', names: ['listed-only.txt'] }).expect(403);
    });

    test.each([['/', ['../outside']], ['/docs', ['../readme.txt']], ['/', ['escape']], ['/', ['escape/secret-plan.txt']]])('refuses %s %j', async (folder, names) => {
      await pat.post('/portal/api/zip').send({ path: folder, names }).expect(403);
    });

    test.each([[undefined], [[]], ['readme.txt'], [[5]], [['.']], [['']]])('refuses a bad selection: %j', async names => {
      await pat.post('/portal/api/zip').send({ path: '/', names }).expect(400);
    });

    test('a missing file is an error in the page, not a broken download', async () => {
      await pat.post('/portal/api/zip').send({ path: '/', names: ['nope.txt'] }).expect(404);
    });

    test('the download works once, and only for the user who asked', async () => {
      const { body } = await pat.post('/portal/api/zip').send({ path: '/', names: ['readme.txt'] }).expect(201);
      await (await signIn('nested')).get(`/portal/api/zip/${body.id}`).expect(404);
      await pat.get(`/portal/api/zip/${body.id}`).expect(200);
      await pat.get(`/portal/api/zip/${body.id}`).expect(404);
    });

    test('a permission taken away meanwhile stops it', async () => {
      const { body } = await pat.post('/portal/api/zip').send({ path: '/', names: ['readme.txt'] }).expect(201);
      const spy = jest.spyOn(db, 'getEffectiveVirtualPaths').mockReturnValue([]);
      try {
        await expect(binary(pat.get(`/portal/api/zip/${body.id}`))).rejects.toThrow();
      } finally { spy.mockRestore(); }
    });

    test('an expired selection is gone', async () => {
      const zips = new ZipDownloads();
      const files = { stat: async () => ({ type: 'file', size: 1, modified: null }), resolve: async () => ({}) } as any;
      const { id } = await zips.prepare(files, 'u', '/', ['a'], p => String(p));
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
      try { expect(zips.take('u', id)).toBeNull(); } finally { now.mockRestore(); }
    });
  });

  describe('preview', () => {
    const preview = (p: string) => pat.get('/portal/api/preview').query({ path: p });

    test('HTML is shown as text and can run nothing', async () => {
      const res = await preview('/page.html').expect(200);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toContain('sandbox');
      expect(res.text).toBe('<script>alert(1)</script>');
    });

    test('SVG, which can carry scripts, has no preview', async () => {
      await preview('/logo.svg').expect(415);
      expect(previewType('x.svg')).toBeNull();
      expect(previewType('x.exe')).toBeNull();
    });

    test('long text is cut', async () => {
      const res = await preview('/big.log').expect(200);
      expect(res.text).toHaveLength(TEXT_PREVIEW_BYTES);
      expect(res.headers['x-preview-truncated']).toBe('true');
    });

    test('images are sent inline, in pieces when asked, and logged', async () => {
      const whole = await preview('/photo.png').expect(200);
      expect(whole.headers['content-type']).toBe('image/png');
      expect(whole.headers['content-disposition']).toBe('inline');
      expect(whole.body.toString()).toBe('PNGDATA-0123456789');
      const part = await preview('/photo.png').set('Range', 'bytes=8-11').expect(206);
      expect(part.body.toString()).toBe('0123');
      const logged = lastActivities().filter(a => a.action === 'PORTAL_DOWNLOAD' && a.path === '/photo.png');
      expect(logged).toHaveLength(1);
    });

    test('reading only a piece of a file is logged too', async () => {
      write(path.join(home, 'clip.mp4'), '0123456789');
      await preview('/clip.mp4').set('Range', 'bytes=1-').expect(206);
      expect(lastActivities().some(a => a.action === 'PORTAL_DOWNLOAD' && a.path === '/clip.mp4')).toBe(true);
    });

    test('follows the same rules as a download', async () => {
      await preview('/hidden/listed-only.txt').expect(403);
      await preview('/escape/secret-plan.txt').expect(403);
      await preview('/nope.txt').expect(404);
      fs.mkdirSync(path.join(home, 'folder.txt'));
      await preview('/folder.txt').expect(400);
    });

    test('is held to the user\'s speed limit', async () => {
      db.updateUser('pat', { downloadLimitKBps: 1000 });
      try {
        expect((await preview('/photo.png').expect(200)).body.toString()).toBe('PNGDATA-0123456789');
        expect(unzip((await zipOf(pat, '/', ['readme.txt'])).body)).toEqual({ 'readme.txt': 'hello' });
      } finally { db.updateUser('pat', { downloadLimitKBps: null }); }
    });
  });

  test('cloud folders: search, ZIP and preview', async () => {
    const s3 = await startFakeS3();
    try {
      const id = db.createStorageConnection({ name: 'b', type: 's3', config: { bucket: 'test-bucket', region: 'us-east-1', endpoint: s3.endpoint, accessKeyId: 'k', secretAccessKey: 's', forcePathStyle: true } } as any);
      const user = db.createUser({ username: 'cloudy', password: 'Portal-Pass1', passwordEnabled: true, guiEnabled: false, portalEnabled: true });
      db.addVirtualPath({ userId: user, virtualPath: '/', localPath: `cloud://${id}/u`, ...FULL_VPATH_PERMS });
      const agent = await signIn('cloudy');
      await agent.post('/portal/api/mkdir').send({ path: '/sub' }).expect(201);
      await agent.put('/portal/api/upload?path=/sub/note.txt').set('Content-Type', 'application/octet-stream').send('y'.repeat(TEXT_PREVIEW_BYTES + 5)).expect(201);
      expect((await search(agent, '/', 'note')).files.map((f: any) => f.name)).toEqual(['sub/note.txt']);
      expect(unzip((await zipOf(agent, '/', ['sub'])).body)['sub/note.txt']).toHaveLength(TEXT_PREVIEW_BYTES + 5);
      expect((await agent.get('/portal/api/preview').query({ path: '/sub/note.txt' }).expect(200)).text).toHaveLength(TEXT_PREVIEW_BYTES);
    } finally { await s3.close(); }
  });
});
