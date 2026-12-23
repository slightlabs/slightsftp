/** The configuration database: portal uploads that can be continued (see db/core.ts for the layers). */
import { WebSessionStore } from './web-sessions';

/** A file on its way in through the portal. How much has arrived is the size of the temporary file. */
export interface PortalUpload {
  id: string;
  username: string;
  virtualPath: string;
  localPath: string;
  tempPath: string;
  size: number;
  /** the file's modification time in the browser: tells a changed file from the same one */
  lastModified: number;
  updatedAt: number;
}

const COLUMNS = 'id, username, virtualPath, localPath, tempPath, size, lastModified, updatedAt';

export abstract class PortalUploadStore extends WebSessionStore {
  private uploads(where: string, params: Array<string | number>): PortalUpload[] {
    if (!this.db) throw new Error('Database not initialized');
    const result = this.db.exec(`SELECT ${COLUMNS} FROM portal_uploads WHERE ${where}`, params);
    if (!result.length) return [];
    return result[0].values.map(([id, username, virtualPath, localPath, tempPath, size, lastModified, updatedAt]) => ({
      id, username, virtualPath, localPath, tempPath, size, lastModified, updatedAt,
    } as PortalUpload));
  }

  savePortalUpload(u: PortalUpload): void {
    if (!this.db) throw new Error('Database not initialized');
    this.db.run(`INSERT INTO portal_uploads (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [u.id, u.username, u.virtualPath, u.localPath, u.tempPath, u.size, u.lastModified, u.updatedAt]);
  }

  getPortalUpload(id: string): PortalUpload | undefined {
    return this.uploads('id = ?', [id])[0];
  }

  listPortalUploads(username: string): PortalUpload[] {
    return this.uploads('username = ?', [username]);
  }

  /** Uploads nobody has continued since `before`. */
  stalePortalUploads(before: number): PortalUpload[] {
    return this.uploads('updatedAt < ?', [before]);
  }

  touchPortalUpload(id: string): void {
    this.db?.run('UPDATE portal_uploads SET updatedAt = ? WHERE id = ?', [Date.now(), id]);
  }

  deletePortalUpload(id: string): void {
    this.db?.run('DELETE FROM portal_uploads WHERE id = ?', [id]);
  }
}
