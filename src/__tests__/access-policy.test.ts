/**
 * access-policy.test.ts — the one permission rule SFTP and FTP share (and the
 * folder rule WebDAV, the portal and share links use).
 */
import { FOLDER_FLAG_FOR, ListenerAction, protocolAllows, vpAllows, writeAccess } from '../access-policy';

const folder = (over: Record<string, unknown> = {}) => ({
  virtualPath: '/docs', canRead: true, canWrite: true, canAppend: true, canDelete: false,
  canList: true, canCreateDir: false, canRename: false, applyToSubdirs: true, ...over,
}) as any;

const everything: Record<ListenerAction, boolean> = {
  canRead: true, canCreate: true, canEdit: true, canAppend: true, canDelete: true, canList: true, canCreateDir: true, canRename: true,
};

describe('protocolAllows (SFTP and FTP)', () => {
  test('without a listener permission entry, the folder decides', () => {
    expect(protocolAllows([folder()], undefined, 'canRead', '/docs/a.txt')).toBe(true);
    expect(protocolAllows([folder()], null, 'canDelete', '/docs/a.txt')).toBe(false);
  });

  test('both the listener permission and the folder must allow it', () => {
    expect(protocolAllows([folder()], { ...everything, canRead: false }, 'canRead', '/docs/a.txt')).toBe(false);
    expect(protocolAllows([folder()], everything, 'canDelete', '/docs/a.txt')).toBe(false);
    expect(protocolAllows([folder({ canDelete: true })], everything, 'canDelete', '/docs/a.txt')).toBe(true);
  });

  test('creating and editing both need the folder write flag', () => {
    expect(FOLDER_FLAG_FOR.canCreate).toBe('canWrite');
    expect(FOLDER_FLAG_FOR.canEdit).toBe('canWrite');
    expect(protocolAllows([folder({ canWrite: false })], everything, 'canCreate', '/docs/new.txt')).toBe(false);
    expect(protocolAllows([folder({ canWrite: false })], everything, 'canEdit', '/docs/a.txt')).toBe(false);
  });

  test('outside every folder nothing is allowed', () => {
    expect(protocolAllows([folder()], everything, 'canRead', '/other/a.txt')).toBe(false);
    expect(protocolAllows([], everything, 'canList', '/')).toBe(false);
  });

  test('"Apply to subdirectories" off: the flag covers the folder itself only', () => {
    const shallow = folder({ applyToSubdirs: false });
    expect(protocolAllows([shallow], everything, 'canRead', '/docs/a.txt')).toBe(true);
    expect(protocolAllows([shallow], everything, 'canRead', '/docs/sub/a.txt')).toBe(false);
  });

  test('the most specific folder wins', () => {
    const paths = [folder(), folder({ virtualPath: '/docs/locked', canRead: false })];
    expect(protocolAllows(paths, everything, 'canRead', '/docs/locked/a.txt')).toBe(false);
    expect(protocolAllows(paths, everything, 'canRead', '/docs/open.txt')).toBe(true);
  });

  test('an unknown action is refused', () => {
    expect(protocolAllows([folder()], everything, 'canFly' as any, '/docs/a.txt')).toBe(false);
  });
});

describe('vpAllows (WebDAV, file portal, share links)', () => {
  test('the folder flag, in reach', () => {
    expect(vpAllows(folder(), 'canRead', '/docs/x')).toBe(true);
    expect(vpAllows(folder(), 'canDelete', '/docs/x')).toBe(false);
    expect(vpAllows(null, 'canRead', '/docs/x')).toBe(false);
  });
});

describe('writeAccess (SFTP OPEN for writing)', () => {
  const only = (...granted: ListenerAction[]) => (a: ListenerAction) => granted.includes(a);

  test('a new file needs create', () => {
    expect(writeAccess(only('canCreate'), false, false)).toBe('full');
    expect(writeAccess(only('canEdit', 'canAppend'), false, false)).toBeNull();
  });

  test('an existing file: edit is full access, append only adds to the end', () => {
    expect(writeAccess(only('canEdit'), true, true)).toBe('full');
    expect(writeAccess(only('canAppend'), true, false)).toBe('append');
    // truncating is not appending
    expect(writeAccess(only('canAppend'), true, true)).toBeNull();
  });
});
