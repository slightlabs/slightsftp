/**
 * automations.test.ts — automatic actions: the rules, the engine on real files
 * and in (fake) cloud storage, and real SFTP / FTP clients setting them off.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import * as ftp from 'basic-ftp';
import request from 'supertest';
import { userFile } from '../automation-files';
import { AutomationEngine, describeAutomation, expandTarget, matchesPattern, ruleMatches, targetBase, targetFolderFor, validateAutomation } from '../automations';
import { cloudPath, getBackend, readAll } from '../cloud-storage';
import { DatabaseManager } from '../database';
import { getQuotaManager } from '../quota';
import { ServerManager } from '../server-manager';
import { trashDir } from '../recycle-bin';
import { WebServer } from '../web-server';
import { Automation, ServerActivity } from '../types';
import { classifyActivity } from '../webhooks';
import { FakeS3, fakeS3Config, startFakeS3 } from './helpers/fake-s3';
import { FULL_VPATH_PERMS, getFreePort, makeTempDir, removeDir, waitFor } from './helpers/test-env';

const SftpClient = require('ssh2-sftp-client');
jest.setTimeout(30000);
const DAY = 86_400_000;

const upload = (over: Record<string, unknown> = {}) => validateAutomation({ name: 'r', trigger: 'upload', action: 'move', targetFolder: '/done', ...over });
const cleanup = (over: Record<string, unknown> = {}) => validateAutomation({ name: 'c', trigger: 'schedule', action: 'delete', folder: '/', olderThanDays: 30, ...over });

describe('rules', () => {
  test.each([
    [null, 'a.txt', true], ['*.csv', 'Report.CSV', true], ['*.csv', 'a.csv.txt', false], ['*.csv, *.txt', 'a.txt', true],
    ['report-??.pdf', 'report-07.pdf', true], ['report-??.pdf', 'report-007.pdf', false], ['a*b*c', 'aXbYbZc', true], ['a*b*c', 'aXbYbZ', false],
    ['*', '.hidden', true], ['a.c', 'abc', false], ['[x]+(1).txt', '[x]+(1).txt', true],
  ])('pattern %s on %s: %s', (pattern, name, expected) => {
    expect(matchesPattern(pattern, name)).toBe(expected);
  });

  test('a pattern full of stars does not take long', () => {
    const started = Date.now();
    expect(matchesPattern('*a'.repeat(60) + 'b', 'a'.repeat(250))).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  test('folder, user and pattern decide; files in the rule\'s own target folder are left alone', () => {
    const rule = upload({ folder: '/in', targetFolder: '/in/archive/{year}', usernameFilter: 'ann', filePattern: '*.csv' });
    expect(ruleMatches(rule, 'ann', '/in/a.csv')).toBe(true);
    expect(ruleMatches(rule, 'ann', '/in/sub/a.csv')).toBe(true);
    expect(ruleMatches(rule, 'bob', '/in/a.csv')).toBe(false);
    expect(ruleMatches(rule, 'ann', '/in/a.txt')).toBe(false);
    expect(ruleMatches(rule, 'ann', '/inbox/a.csv')).toBe(false);
    expect(ruleMatches(rule, 'ann', '/in/archive/2026/a.csv')).toBe(false);
    expect(ruleMatches(rule, 'ann', '/in/archive-old/a.csv')).toBe(true);
    // moving up: the target folder contains the rule's folder
    expect(ruleMatches(upload({ folder: '/in/new', targetFolder: '/in' }), 'ann', '/in/new/a')).toBe(true);
  });

  test('target folders: placeholders, and subfolders are kept', () => {
    const now = new Date(2026, 2, 5);
    expect(targetFolderFor(upload({ folder: '/in', targetFolder: '/out/{year}-{month}-{day}/{user}' }), 'ann', '/in/x/y/a', now)).toBe('/out/2026-03-05/ann/x/y');
    expect(targetFolderFor(upload(), 'ann', '/a', now)).toBe('/done');
    expect(expandTarget('/x/{user}', '../evil', now)).toBe('/x/.._evil');
    expect(expandTarget('/x/{user}', '..', now)).toBe('/x/_');
    expect(targetBase('/a/b/{year}/c')).toBe('/a/b');
  });

  test.each([
    [{ name: '' }, /name is required/], [{ trigger: 'x' }, /when the rule runs/], [{ action: 'delete' }, /moved or copied/], [{ targetFolder: '' }, /target folder/],
    [{ targetFolder: '/../etc' }, /must not contain/], [{ targetFolder: '/x/{pass}' }, /can use/], [{ targetFolder: '/' }, /different folder/],
    [{ folder: '/in', targetFolder: '/in/' }, /different folder/], [{ folder: '/in', targetFolder: '/in/{year}' }, /folder of their own/],
    [{ filePattern: 'sub/*.csv' }, /file names/], [{ filePattern: '*.csv,,' }, /empty part/], [{ filePattern: 'x'.repeat(201) }, /too long/],
    [{ trigger: 'schedule', action: 'delete' }, /folder to look in/], [{ trigger: 'schedule', action: 'copy', folder: '/a' }, /moved or deleted/],
    [{ trigger: 'schedule', action: 'delete', folder: '/a' }, /how many days/], [{ trigger: 'schedule', action: 'delete', folder: '/a', olderThanDays: 0 }, /how many days/],
    [{ trigger: 'schedule', action: 'delete', folder: '/a', olderThanDays: '' }, /how many days/], [{ trigger: 'schedule', action: 'delete', folder: '/a', olderThanDays: 3, intervalHours: 0 }, /1 to 720/],
  ])('refuses %j', (over, message) => {
    expect(() => upload(over)).toThrow(message);
  });

  test('cleans what it is given, and a partial change keeps the rest', () => {
    const rule = cleanup({ name: '  Tidy ', folder: 'old\\', olderThanDays: '7', usernameFilter: ' ann ', targetFolder: '/ignored' });
    expect(rule).toMatchObject({ name: 'Tidy', folder: '/old', olderThanDays: 7, intervalHours: 24, usernameFilter: 'ann', targetFolder: null, enabled: true });
    expect(validateAutomation({ trigger: 'schedule', action: 'delete', folder: '/a', olderThanDays: 2 }, upload())).toMatchObject({ intervalHours: 24, targetFolder: null });
    expect(validateAutomation({ enabled: false }, { ...rule, id: 4 })).toEqual({ ...rule, id: 4, enabled: false });
  });

  test('a scheduled rule first runs one interval after it was made', () => {
    expect(describeAutomation({ ...cleanup(), createdAt: '2026-01-01T00:00:00.000Z' }).nextRunAt).toBe('2026-01-02T00:00:00.000Z');
    expect(describeAutomation({ ...cleanup(), createdAt: '2026-01-01T00:00:00.000Z', lastRunAt: '2026-02-01T00:00:00.000Z' }).nextRunAt).toBe('2026-02-02T00:00:00.000Z');
    expect(describeAutomation({ ...cleanup({ enabled: false }), createdAt: '2026-01-01T00:00:00.000Z' }).nextRunAt).toBeNull();
    expect(describeAutomation(upload()).nextRunAt).toBeNull();
  });
});

describe('engine', () => {
  let dir: string;
  let home: string;
  let db: DatabaseManager;
  let engine: AutomationEngine;
  let annId: number;
  let activity: ServerActivity[];

  beforeEach(async () => {
    dir = makeTempDir('automations');
    home = path.join(dir, 'ann');
    fs.mkdirSync(home);
    db = new DatabaseManager(path.join(dir, 'config.db'));
    await db.init();
    db.setSetting('recycleBinDir', path.join(dir, 'bin'));
    annId = db.createUser({ username: 'ann', password: 'Ann-Pass-123', passwordEnabled: true, guiEnabled: false });
    db.addVirtualPath({ userId: annId, virtualPath: '/', localPath: home, ...FULL_VPATH_PERMS });
    activity = [];
    db.onActivity(a => activity.push(a));
    engine = new AutomationEngine(db, { settleMs: 40 });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await engine.stop();
    db.close();
    removeDir(dir);
  });

  const put = (name: string, content = name) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const read = (name: string) => fs.readFileSync(path.join(home, name), 'utf8');
  const exists = (name: string) => fs.existsSync(path.join(home, name));
  const log = (action: string, p: string, username = 'ann') => db.logActivity({ listenerId: null, username, action, path: p, success: true });
  const uploaded = (name: string, content?: string) => { put(name, content); log('UPLOAD', `/${name}`); };
  const actions = (prefix = 'AUTOMATION') => activity.filter(a => a.action.startsWith(prefix)).map(a => `${a.action} ${a.path}`);
  const later = (days: number) => new Date(Date.now() + days * DAY);

  describe('after an upload', () => {
    test('moves the file, keeps its time, logs it, and sets off no other rule or webhook', async () => {
      const id = db.createAutomation(upload({ folder: '/in', targetFolder: '/done/{user}' }));
      db.createAutomation(upload({ folder: '/done', targetFolder: '/again' }));
      put('in/sub/a.csv', 'data');
      fs.utimesSync(path.join(home, 'in/sub/a.csv'), 1e9, 1e9);
      log('UPLOAD', '/in/sub/a.csv');
      await engine.idle();
      expect(exists('in/sub/a.csv')).toBe(false);
      expect(read('done/ann/sub/a.csv')).toBe('data');
      expect(fs.statSync(path.join(home, 'done/ann/sub/a.csv')).mtimeMs).toBe(1e12);
      expect(actions()).toEqual(['AUTOMATION_MOVED /in/sub/a.csv -> /done/ann/sub/a.csv']);
      expect(classifyActivity(activity[activity.length - 1])).toBeNull();
      expect(db.getAutomation(id)!.lastResult).toBe('ok: moved /in/sub/a.csv to /done/ann/sub/a.csv');
    });

    test('rules run in order: copy, then move; nothing after the move; disabled rules never', async () => {
      db.createAutomation(upload({ action: 'copy', targetFolder: '/copy' }));
      db.createAutomation(upload({ enabled: false, targetFolder: '/off' }));
      db.createAutomation(upload({ targetFolder: '/moved' }));
      db.createAutomation(upload({ targetFolder: '/never' }));
      uploaded('a.txt');
      await engine.idle();
      expect(fs.readdirSync(home).sort()).toEqual(['copy', 'moved']);
      expect([read('copy/a.txt'), read('moved/a.txt')]).toEqual(['a.txt', 'a.txt']);
    });

    test('names that are taken: keep both, or replace through the recycle bin', async () => {
      const id = db.createAutomation(upload());
      put('done/a.tar.gz', 'first');
      uploaded('a.tar.gz', 'second');
      await engine.idle();
      uploaded('a.tar.gz', 'third');
      await engine.idle();
      expect([read('done/a.tar.gz'), read('done/a.tar (2).gz'), read('done/a.tar (3).gz')]).toEqual(['first', 'second', 'third']);

      db.updateAutomation(id, upload({ onConflict: 'replace' }));
      uploaded('a.tar.gz', 'fourth');
      await engine.idle();
      expect(read('done/a.tar.gz')).toBe('fourth');
      const [old] = db.listTrashItems('ann');
      expect(old.virtualPath).toBe('/done/a.tar.gz');
      expect(fs.readFileSync(old.trashPath, 'utf8')).toBe('first');
      expect(fs.readdirSync(path.join(home, 'done')).length).toBe(3); // nothing temporary left
    });

    test('many files of one name at once all survive', async () => {
      db.createAutomation(upload({ folder: '/in', targetFolder: '/flat' }));
      for (const n of [1, 2, 3, 4, 5]) uploaded('in/x.txt', String(n)), await engine.idle();
      expect(fs.readdirSync(path.join(home, 'flat')).length).toBe(5);
    });

    test('a temporary name is waited for: renamed soon, late, before the upload was logged, or with its folder', async () => {
      db.createAutomation(upload());
      // WinSCP: upload, then rename
      uploaded('soon.zip.filepart');
      fs.renameSync(path.join(home, 'soon.zip.filepart'), path.join(home, 'soon.zip'));
      log('RENAME', '/soon.zip.filepart -> /soon.zip');
      // the final name comes after the settle time
      uploaded('late.zip.filepart');
      await engine.idle();
      expect(exists('late.zip.filepart')).toBe(true);
      fs.renameSync(path.join(home, 'late.zip.filepart'), path.join(home, 'late.zip'));
      log('RENAME', '/late.zip.filepart -> /late.zip');
      // the checksum took longer than the rename
      put('early.zip');
      log('RENAME', '/early.upload -> /early.zip');
      log('UPLOAD', '/early.upload');
      // a name with an arrow in it, and a renamed folder
      put('x -> y');
      log('UPLOAD', '/x');
      log('RENAME', '/x -> /x -> y');
      put('new/f.txt');
      log('PORTAL_UPLOAD', '/old/f.txt');
      log('PORTAL_RENAME', '/old -> /new');
      await engine.idle();
      expect(['soon.zip', 'late.zip', 'early.zip', 'x -> y', 'new/f.txt'].filter(f => !exists(`done/${f}`))).toEqual([]);
      expect(actions('AUTOMATION_FAILED')).toEqual([]);
    });

    test('a file that still changes is left alone until it no longer does', async () => {
      db.createAutomation(upload());
      uploaded('grow.log', '1');
      for (let i = 0; i < 6; i++) {
        await new Promise(r => setTimeout(r, 25));
        expect(exists('done/grow.log')).toBe(false);
        fs.appendFileSync(path.join(home, 'grow.log'), 'x');
      }
      await engine.idle();
      expect(read('done/grow.log')).toBe('1xxxxxx');
    });

    test('a file deleted meanwhile, failed uploads and downloads do nothing', async () => {
      db.createAutomation(upload());
      log('UPLOAD', '/gone.txt');
      put('b.txt');
      log('DOWNLOAD', '/b.txt');
      db.logActivity({ listenerId: null, username: 'ann', action: 'UPLOAD', path: '/b.txt', success: false });
      log('UPLOAD', '/b.txt', 'nobody');
      await engine.idle();
      expect(actions()).toEqual([]);
      expect(exists('b.txt')).toBe(true);
    });

    test('stopping handles the uploads still waiting', async () => {
      const slow = new AutomationEngine(db, { settleMs: 60_000 });
      db.createAutomation(upload({ action: 'copy' }));
      uploaded('last.txt');
      await slow.stop();
      expect(exists('done/last.txt')).toBe(true);
    });
  });

  describe('stays inside the user\'s folders', () => {
    test('a target folder outside every mapping, or through a link that leads out, is refused and the file kept', async () => {
      db.deleteVirtualPath(db.getVirtualPaths(annId)[0].id!);
      db.addVirtualPath({ userId: annId, virtualPath: '/docs', localPath: home, ...FULL_VPATH_PERMS });
      const outside = path.join(dir, 'outside');
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(home, 'link'));
      const id = db.createAutomation(upload({ targetFolder: '/elsewhere' }));
      put('a.txt');
      log('UPLOAD', '/docs/a.txt');
      await engine.idle();
      expect(db.getAutomation(id)!.lastResult).toMatch(/^failed: .*ann has no folder \/elsewhere/);
      db.updateAutomation(id, upload({ targetFolder: '/docs/link/deep' }));
      log('UPLOAD', '/docs/a.txt');
      await engine.idle();
      expect(actions('AUTOMATION_FAILED')).toHaveLength(2);
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(read('a.txt')).toBe('a.txt');
    });

    test('links are neither followed nor touched', async () => {
      const outside = path.join(dir, 'secret');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 's.txt'), 's');
      fs.symlinkSync(outside, path.join(home, 'dir'));
      fs.symlinkSync(path.join(outside, 's.txt'), path.join(home, 'file'));
      fs.symlinkSync(path.join(home, 'own'), path.join(home, 'inner'));
      put('own', 'mine');
      expect(await userFile(db, db.getEffectiveVirtualPaths(annId), '/own')).toMatchObject({ size: 4 });
      expect(await userFile(db, db.getEffectiveVirtualPaths(annId), '/inner')).toBeNull();
      const result = await engine.run({ ...cleanup(), id: db.createAutomation(cleanup()) }, later(31));
      expect(result.files).toBe(1);
      expect(fs.readdirSync(home).sort()).toEqual(['dir', 'file', 'inner']);
      expect(fs.existsSync(path.join(outside, 's.txt'))).toBe(true);
      expect(await userFile(db, db.getEffectiveVirtualPaths(annId), '/file')).toBeNull();
    });
  });

  describe('on a schedule', () => {
    const run = (rule: Automation, now: Date) => {
      const id = db.createAutomation(rule);
      return engine.run(db.getAutomation(id)!, now);
    };

    test('deletes only files old enough, into the recycle bin, and folders stay', async () => {
      put('logs/a.log'); put('logs/deep/b.log'); put('logs/keep.txt'); put('other/c.log');
      const rule = cleanup({ folder: '/logs', filePattern: '*.log' });
      expect(await engine.preview(rule)).toEqual({ files: 0, bytes: 0, list: [] });
      expect(await run(rule, later(29))).toMatchObject({ files: 0, failed: 0 });
      const preview = await engine.preview(rule, later(31));
      expect(preview.files).toBe(2);
      expect(preview.list.map(f => f.path).sort()).toEqual(['/logs/a.log', '/logs/deep/b.log']);
      expect(exists('logs/a.log')).toBe(true); // a preview changes nothing
      expect(await run(rule, later(31))).toEqual({ files: 2, failed: 0, message: 'ok: 2 files deleted' });
      expect([exists('logs/deep'), exists('logs/keep.txt'), exists('other/c.log'), exists('logs/a.log')]).toEqual([true, true, true, false]);
      expect(db.listTrashItems('ann').map(t => t.virtualPath).sort()).toEqual(['/logs/a.log', '/logs/deep/b.log']);
      expect(actions().sort()).toEqual(['AUTOMATION_DELETED (to recycle bin) /logs/a.log', 'AUTOMATION_DELETED (to recycle bin) /logs/deep/b.log']);
    });

    test('a file uploaded today that kept an old modification time is not old', async () => {
      put('photo.jpg');
      fs.utimesSync(path.join(home, 'photo.jpg'), 1e9, 1e9);
      expect((await run(cleanup(), new Date())).files).toBe(0);
      expect(exists('photo.jpg')).toBe(true);
    });

    test('archives old files once, keeping subfolders', async () => {
      const rule = cleanup({ action: 'move', targetFolder: '/archive/{year}' });
      put('x/a.txt');
      expect((await run(rule, later(31))).files).toBe(1);
      const year = new Date().getFullYear();
      expect(read(`archive/${year}/x/a.txt`)).toBe('x/a.txt');
      expect((await run(rule, later(900))).files).toBe(0);
    });

    test('uploads in progress, the recycle bin and folders hidden by another mapping are left alone', async () => {
      const other = path.join(dir, 'other');
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, 'o.txt'), 'o');
      db.addVirtualPath({ userId: annId, virtualPath: '/shared', localPath: other, ...FULL_VPATH_PERMS });
      db.setSetting('recycleBinDir', path.join(home, 'bin'));
      put('shared/hidden.txt'); put('bin/1/t.txt'); put(`.${'a'.repeat(24)}.part`); put('n.txt');
      const preview = await engine.preview(cleanup(), later(31));
      expect(preview.list.map(f => f.path).sort()).toEqual(['/n.txt', '/shared/o.txt']);
      expect(trashDir(db)).toBe(path.join(home, 'bin'));
    });

    test('every user, or one; a folder several users share is handled once; users without the folder are skipped', async () => {
      const bob = db.createUser({ username: 'bob', password: 'Bob-Pass-123', passwordEnabled: true, guiEnabled: false });
      db.addVirtualPath({ userId: bob, virtualPath: '/team', localPath: home, ...FULL_VPATH_PERMS });
      put('a.txt'); put('team/b.txt');
      expect((await engine.preview(cleanup(), later(31))).files).toBe(2);
      expect((await engine.preview(cleanup({ usernameFilter: 'bob', folder: '/team' }), later(31))).list.map(f => f.path).sort()).toEqual(['/team/a.txt', '/team/team/b.txt']);
      expect((await engine.preview(cleanup({ folder: '/nowhere' }), later(31))).files).toBe(0);
      await expect(engine.preview(cleanup({ usernameFilter: 'zoe' }), later(31))).rejects.toThrow('There is no user "zoe"');
      expect(await run(cleanup({ usernameFilter: 'zoe' }), later(31))).toMatchObject({ files: 0, failed: 1, message: expect.stringContaining('no user "zoe"') });
    });

    test('runs when due, not before, not when off, and not twice at once', async () => {
      const id = db.createAutomation(cleanup({ intervalHours: 24 }));
      db.createAutomation(cleanup({ enabled: false }));
      put('a.txt');
      await engine.tick(new Date(Date.now() + 23 * 3_600_000));
      expect(db.getAutomation(id)!.lastRunAt).toBeNull();
      const due = later(40);
      await engine.tick(due);
      expect(db.getAutomation(id)).toMatchObject({ lastRunAt: due.toISOString(), lastResult: 'ok: 1 file deleted' });
      expect(db.listAutomations()[1].lastRunAt).toBeNull();
      put('b.txt');
      await engine.tick(new Date(due.getTime() + 3_600_000));
      expect(exists('b.txt')).toBe(true);
      const rule = db.getAutomation(id)!;
      const [first, second] = await Promise.allSettled([engine.run(rule), engine.run(rule)]);
      expect([first.status, second.status]).toEqual(['fulfilled', 'rejected']);
      await expect(engine.run(upload())).rejects.toThrow(/after each upload/);
    });

    test('one failure entry per run, and the other files are still handled', async () => {
      put('a.txt'); put('b.txt'); put('c.txt');
      fs.mkdirSync(path.join(home, 'done/a.txt'), { recursive: true });
      const result = await run(cleanup({ name: 'Arch', action: 'move', targetFolder: '/done', onConflict: 'replace' }), later(31));
      expect(result).toMatchObject({ files: 2, failed: 1 });
      expect(actions('AUTOMATION_FAILED')).toHaveLength(1);
      expect(activity.find(a => a.action.startsWith('AUTOMATION_FAILED'))).toMatchObject({ success: false, username: 'system' });
      expect(exists('a.txt')).toBe(true);
    });
  });

  test('copies count against the quota; without room nothing is copied', async () => {
    db.updateUser('ann', { quotaBytes: 1500 });
    const id = db.createAutomation(upload({ action: 'copy' }));
    uploaded('big.bin', 'x'.repeat(1000));
    await engine.idle();
    expect(db.getAutomation(id)!.lastResult).toMatch(/quota/i);
    expect(exists('done/big.bin')).toBe(false);
    uploaded('small.bin', 'x'.repeat(100));
    await engine.idle();
    expect(exists('done/small.bin')).toBe(true);
    expect((await getQuotaManager(db).usage(db.getUser('ann')!)).usedBytes).toBe(1200);
  });

  test('to another disk: copied whole, then the original goes; a change meanwhile keeps the original', async () => {
    const id = db.createAutomation(upload());
    const real = fs.promises.link;
    jest.spyOn(fs.promises, 'link').mockImplementation(async (from, to) => {
      if (String(from) === path.join(home, 'a.txt')) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      return real(from, to);
    });
    uploaded('a.txt', 'far');
    await engine.idle();
    expect([exists('a.txt'), read('done/a.txt')]).toEqual([false, 'far']);

    const copy = fs.promises.copyFile;
    jest.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (from, to, mode) => {
      await copy(from, to, mode);
      fs.appendFileSync(String(from), ' and more');
    });
    uploaded('a.txt', 'again');
    await engine.idle();
    expect(read('a.txt')).toBe('again and more');
    expect(db.getAutomation(id)!.lastResult).toMatch(/changed while it was being copied/);
    expect(fs.readdirSync(path.join(home, 'done'))).toEqual(['a.txt']);
  });

  test('a moved file is never visible empty, and file systems without hard links work too', async () => {
    db.createAutomation(upload());
    const rename = jest.spyOn(fs.promises, 'rename');
    const open = jest.spyOn(fs.promises, 'open');
    uploaded('a.txt', 'one');
    await engine.idle();
    expect(read('done/a.txt')).toBe('one');
    expect([rename.mock.calls.length, open.mock.calls.length]).toEqual([0, 0]);

    jest.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('not permitted'), { code: 'EPERM' }));
    uploaded('a.txt', 'two');
    await engine.idle();
    expect([read('done/a.txt'), read('done/a (2).txt'), exists('a.txt')]).toEqual(['one', 'two', false]);
  });

  test.each(['same disk', 'another disk'])('a file that cannot be taken away from its folder is not left in two places (%s)', async where => {
    const id = db.createAutomation(upload());
    const link = fs.promises.link;
    jest.spyOn(fs.promises, 'link').mockImplementation(async (from, to) => {
      if (where === 'another disk' && String(from) === path.join(home, 'a.txt')) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      return link(from, to);
    });
    const unlink = fs.promises.unlink;
    jest.spyOn(fs.promises, 'unlink').mockImplementation(async p => {
      if (String(p) === path.join(home, 'a.txt')) throw Object.assign(new Error('EACCES: no'), { code: 'EACCES' });
      return unlink(p);
    });
    uploaded('a.txt');
    await engine.idle();
    expect([exists('a.txt'), fs.readdirSync(path.join(home, 'done'))]).toEqual([true, []]);
    expect(db.getAutomation(id)!.lastResult).toMatch(/^failed/);
  });

  test('two mappings of one folder: the file is not moved onto itself', async () => {
    db.addVirtualPath({ userId: annId, virtualPath: '/same', localPath: home, ...FULL_VPATH_PERMS });
    const id = db.createAutomation(upload({ targetFolder: '/same', onConflict: 'replace' }));
    uploaded('a.txt');
    await engine.idle();
    expect(read('a.txt')).toBe('a.txt');
    expect(db.getAutomation(id)!.lastResult).toMatch(/in the target folder already/);
  });

  test('a folder reached through a link inside the user\'s folders is the same folder', async () => {
    fs.mkdirSync(path.join(home, 'real'));
    fs.symlinkSync(path.join(home, 'real'), path.join(home, 'alias'));
    for (const onConflict of ['rename', 'replace']) {
      const id = db.createAutomation(upload({ folder: '/real', targetFolder: '/alias', onConflict }));
      uploaded('real/a.txt');
      await engine.idle();
      expect(db.getAutomation(id)!.lastResult).toMatch(/in the target folder already/);
      expect(fs.readdirSync(path.join(home, 'real'))).toEqual(['a.txt']);
      db.deleteAutomation(id);
    }
  });

  describe('cloud storage', () => {
    let s3: FakeS3;
    let id: number;
    beforeEach(async () => {
      s3 = await startFakeS3();
      id = db.createStorageConnection({ name: 'S3', type: 's3', config: fakeS3Config(s3) });
      db.addVirtualPath({ userId: annId, virtualPath: '/cloud', localPath: cloudPath(id, 'ann'), ...FULL_VPATH_PERMS });
    });
    afterEach(() => s3.close());
    const store = (key: string, body: string) => getBackend(db, id).write(`ann/${key}`, Readable.from([Buffer.from(body)]));
    const text = async (key: string) => (await readAll(await getBackend(db, id).read(`ann/${key}`))).toString();
    const has = async (key: string) => !!(await getBackend(db, id).stat(`ann/${key}`));

    test('moves up, down and within the bucket; names and replacing work as on disk', async () => {
      const rule = db.createAutomation(upload({ folder: '/in', targetFolder: '/cloud/in' }));
      uploaded('in/a.txt', 'one');
      await engine.idle();
      uploaded('in/a.txt', 'two');
      await engine.idle();
      expect([await text('in/a.txt'), await text('in/a (2).txt'), exists('in/a.txt')]).toEqual(['one', 'two', false]);

      db.updateAutomation(rule, upload({ folder: '/cloud/in', targetFolder: '/cloud/done', onConflict: 'replace' }));
      await store('done/a.txt', 'old');
      log('UPLOAD', '/cloud/in/a.txt');
      await engine.idle();
      expect([await text('done/a.txt'), await has('in/a.txt')]).toEqual(['one', false]);

      db.updateAutomation(rule, upload({ folder: '/cloud/done', targetFolder: '/home' }));
      log('UPLOAD', '/cloud/done/a.txt');
      await engine.idle();
      expect([read('home/a.txt'), await has('done/a.txt')]).toEqual(['one', false]);
      expect(actions('AUTOMATION_FAILED')).toEqual([]);
    });

    test('old objects are deleted, new ones kept', async () => {
      await store('logs/a.log', 'a');
      await store('logs/deep/b.log', 'b');
      const rule = db.getAutomation(db.createAutomation(cleanup({ folder: '/cloud/logs' })))!;
      expect((await engine.run(rule)).files).toBe(0);
      expect((await engine.run(rule, later(31))).files).toBe(2);
      expect([await has('logs/a.log'), await has('logs/deep/b.log')]).toEqual([false, false]);
    });

    test('old objects are archived to a local folder and within the bucket', async () => {
      await store('logs/a.log', 'a');
      const local = db.getAutomation(db.createAutomation(cleanup({ action: 'move', folder: '/cloud/logs', targetFolder: '/old' })))!;
      expect(await engine.run(local, later(31))).toMatchObject({ files: 1, failed: 0 });
      expect([read('old/a.log'), await has('logs/a.log')]).toEqual(['a', false]);
      await store('logs/b.log', 'b');
      const inside = db.getAutomation(db.createAutomation(cleanup({ action: 'move', folder: '/cloud', targetFolder: '/cloud/old' })))!;
      expect(await engine.run(inside, later(31))).toMatchObject({ files: 1, failed: 0 });
      expect(await text('old/logs/b.log')).toBe('b');
      expect((await engine.run(inside, later(99))).files).toBe(0);
    });

    test('an object replaced after the folder was listed is not deleted', async () => {
      await store('logs/a.log', 'a');
      await store('logs/b.log', 'b');
      const rule = db.getAutomation(db.createAutomation(cleanup({ folder: '/cloud/logs' })))!;
      const backend = getBackend(db, id);
      const list = backend.list.bind(backend);
      jest.spyOn(backend, 'list').mockImplementation(async key => {
        const entries = await list(key);
        await store('logs/b.log', 'a new version');
        return entries;
      });
      expect((await engine.run(rule, later(31))).files).toBe(1);
      expect([await has('logs/a.log'), await text('logs/b.log')]).toEqual([false, 'a new version']);
    });

    test('an upload to the bucket that fails keeps the original', async () => {
      const rule = db.createAutomation(upload({ folder: '/in', targetFolder: '/cloud/in' }));
      put('in/a.txt', 'keep me');
      await s3.close();
      log('UPLOAD', '/in/a.txt');
      await engine.idle();
      expect(read('in/a.txt')).toBe('keep me');
      expect(db.getAutomation(rule)!.lastResult).toMatch(/^failed/);
      s3 = await startFakeS3();
    });
  });

  test('real uploads through the file portal, an upload link and WebDAV; the REST API', async () => {
    db.updateUser('ann', { portalEnabled: true });
    db.setSetting('webdavEnabled', 'true');
    db.createUser({ username: 'admin', password: 'Admin-Pass-1', passwordEnabled: true, guiEnabled: true });
    fs.mkdirSync(path.join(home, 'in'));
    const web = new WebServer(db, new ServerManager(db), await getFreePort(), { automations: engine });
    await web.start();
    try {
      const base = `http://127.0.0.1:${(web as any).port}`;
      const admin = request.agent(base);
      await request(base).get('/api/automations').expect(401);
      await admin.post('/api/login').send({ username: 'admin', password: 'Admin-Pass-1' }).expect(200);
      const rule = (await admin.post('/api/automations').send({ name: 'Sort', trigger: 'upload', action: 'move', folder: '/in', targetFolder: '/done' }).expect(201)).body;
      await admin.post('/api/automations').send({ name: 'Sort' }).expect(400);
      await admin.post(`/api/automations/${rule.id}/run`).expect(400);
      await admin.put('/api/automations/999').send({ enabled: false }).expect(404);

      const ann = request.agent(base);
      await ann.post('/portal/api/login').send({ username: 'ann', password: 'Ann-Pass-123' }).expect(200);
      await ann.put('/portal/api/upload').query({ path: '/in/portal.txt' }).set('Content-Type', 'application/octet-stream').send(Buffer.from('p')).expect(201);
      const share = (await ann.post('/portal/api/shares').send({ path: '/in', type: 'upload' }).expect(201)).body;
      await request(base).put(`/s/${share.url.split('/s/')[1]}/upload`).query({ name: 'link.txt' }).set('Content-Type', 'application/octet-stream').send(Buffer.from('l')).expect(201);
      await request(base).put('/webdav/in/dav.txt').auth('ann', 'Ann-Pass-123').set('Content-Type', 'text/plain').send('d').expect(201);
      await waitFor(() => ['portal.txt', 'link.txt', 'dav.txt'].every(f => exists(`done/${f}`)));
      expect(fs.readdirSync(path.join(home, 'in'))).toEqual([]);
      expect((await admin.get('/api/automations').expect(200)).body[0].lastResult).toMatch(/^ok: moved/);
    } finally {
      await web.stop();
    }
  });

  test('real clients: SFTP and FTP uploads, with a rename by relative name over FTP', async () => {
    db.createAutomation(upload({ folder: '/in', targetFolder: '/done' }));
    fs.mkdirSync(path.join(home, 'in'));
    const [sftpPort, ftpPort] = [await getFreePort(), await getFreePort()];
    db.subscribeUserToListener(annId, db.createListener({ name: 'SFTP', protocol: 'SFTP', bindingIp: '127.0.0.1', port: sftpPort, enabled: true }));
    db.subscribeUserToListener(annId, db.createListener({ name: 'FTP', protocol: 'FTP', bindingIp: '127.0.0.1', port: ftpPort, enabled: true }));
    const manager = new ServerManager(db);
    await manager.startAllEnabledListeners();
    const sftp = new SftpClient();
    const client = new ftp.Client(10_000);
    try {
      await sftp.connect({ host: '127.0.0.1', port: sftpPort, username: 'ann', password: 'Ann-Pass-123' });
      await sftp.put(Buffer.from('via sftp'), '/in/s.txt.filepart');
      await sftp.rename('/in/s.txt.filepart', '/in/s.txt');
      await waitFor(() => exists('done/s.txt'));
      await client.access({ host: '127.0.0.1', port: ftpPort, user: 'ann', password: 'Ann-Pass-123' });
      await client.cd('/in');
      await client.uploadFrom(Readable.from([Buffer.from('via ftp')]), 'f.txt.part');
      await client.rename('f.txt.part', 'f.txt');
      await waitFor(() => exists('done/f.txt'));
      expect([read('done/s.txt'), read('done/f.txt')]).toEqual(['via sftp', 'via ftp']);
      expect(fs.readdirSync(path.join(home, 'in'))).toEqual([]);
    } finally {
      client.close();
      await sftp.end();
      await manager.stopAllListeners();
    }
  });
});
