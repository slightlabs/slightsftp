/** The configuration database: the activity log and settings (see db/core.ts for the layers). */
import logger from '../logger';
import { ServerActivity } from '../types';
import type { ActivityFilter } from '../activity-export';
import { isSealed } from '../secret-box';
import { SECRET_SETTINGS } from '../settings-policy';
import { GroupStore } from './groups';

/**
 * A point in time the way the log stores it ("2026-12-10 20:00:00", UTC). The
 * two are compared as text, so an ISO string ("2026-12-10T08:00...") would
 * count as later than every entry of that day.
 */
function storedTime(time: string | Date): string {
  if (typeof time === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(time)) return time;
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) throw new Error('Enter a valid date');
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

const toActivity = (row: unknown[]): ServerActivity => ({
  id: row[0] as number,
  listenerId: row[1] as number,
  username: row[2] as string,
  action: row[3] as string,
  path: row[4] as string,
  timestamp: row[5] as string,
  success: (row[6] as number) === 1,
  bytes: (row[7] as number | null) ?? null,
  checksum: (row[8] as string | null) ?? null
});

export abstract class ActivityStore extends GroupStore {
  // Activity logging
  logActivity(activity: ServerActivity): void {
    if (!this.conn) throw new Error('Database not initialized');

    this.pendingActivities.push([
      activity.listenerId,
      activity.username,
      activity.action,
      activity.path,
      activity.success ? 1 : 0,
      activity.bytes ?? null,
      activity.checksum ?? null
    ]);
    if (!this.activityFlush) this.activityFlush = setImmediate(() => this.flushActivities());

    for (const listener of this.activityListeners) {
      try {
        listener({ ...activity, timestamp: activity.timestamp || new Date().toISOString() });
      } catch (err) {
        logger.error('Activity listener failed:', err);
      }
    }
  }

  /** Be notified of every activity entry as it is logged (used by webhooks). */
  onActivity(listener: (activity: ServerActivity) => void): () => void {
    this.activityListeners.push(listener);
    return () => { this.activityListeners = this.activityListeners.filter(l => l !== listener); };
  }

  getRecentActivities(listenerId?: number, limit: number = 100): ServerActivity[] {
    if (!this.db) throw new Error('Database not initialized');
    
    let result;
    
    if (listenerId !== undefined) {
      result = this.db.exec(`
        SELECT * FROM server_activities 
        WHERE listenerId = ? 
        ORDER BY timestamp DESC 
        LIMIT ?
      `, [listenerId, limit]);
    } else {
      result = this.db.exec(`
        SELECT * FROM server_activities 
        ORDER BY timestamp DESC 
        LIMIT ?
      `, [limit]);
    }

    return result.length ? result[0].values.map(toActivity) : [];
  }

  /** Entries that match, newest first; `beforeId` continues after the last one of the previous call. */
  findActivities(filter: ActivityFilter, limit: number, beforeId?: number): ServerActivity[] {
    if (!this.db) throw new Error('Database not initialized');
    const where: string[] = [];
    const params: Array<string | number> = [];
    const contains = (expression: string, value: string) => {
      where.push(`${expression} LIKE ? ESCAPE '\\'`);
      params.push(`%${value.replace(/[\\%_]/g, '\\$&')}%`);
    };
    for (const word of filter.text?.split(/\s+/) ?? []) {
      contains("(username || ' ' || action || ' ' || path || ' ' || COALESCE((SELECT name FROM listeners WHERE listeners.id = listenerId), 'Admin GUI'))", word);
    }
    if (filter.user) contains('username', filter.user);
    if (filter.action) contains('action', filter.action);
    if (filter.from) { where.push('timestamp >= ?'); params.push(storedTime(filter.from)); }
    if (filter.to) { where.push('timestamp <= ?'); params.push(storedTime(filter.to)); }
    if (filter.failed) where.push('success = 0');
    if (beforeId !== undefined) { where.push('id < ?'); params.push(beforeId); }
    const result = this.db.exec(
      `SELECT * FROM server_activities ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`, [...params, limit]);
    return result.length ? result[0].values.map(toActivity) : [];
  }

  clearActivitiesByDate(beforeDate: string): number {
    if (!this.db) throw new Error('Database not initialized');
    
    const before = storedTime(beforeDate);
    const result = this.db.exec('SELECT COUNT(*) FROM server_activities WHERE timestamp < ?', [before]);
    const count = result[0].values[0][0] as number;
    
    this.db.run('DELETE FROM server_activities WHERE timestamp < ?', [before]);
    
    return count;
  }

  clearAllActivities(): number {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT COUNT(*) FROM server_activities');
    const count = result[0].values[0][0] as number;
    
    this.db.run('DELETE FROM server_activities');
    
    return count;
  }

  cleanupOldActivities(): number {
    if (!this.db) throw new Error('Database not initialized');
    
    const retentionDays = parseInt(this.getSetting('logRetentionDays') || '30');
    const beforeDate = new Date();
    beforeDate.setDate(beforeDate.getDate() - retentionDays);
    
    return this.clearActivitiesByDate(beforeDate.toISOString());
  }

  getActivityCount(): number {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT COUNT(*) FROM server_activities');
    return result[0].values[0][0] as number;
  }

  // Settings operations
  getSetting(key: string): string | undefined {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT value FROM settings WHERE key = ?', [key]);
    if (result.length === 0 || result[0].values.length === 0) return undefined;
    
    const value = result[0].values[0][0] as string;
    if (!SECRET_SETTINGS.has(key)) return value;
    const plain = this.unseal(value, `the ${key} setting`);
    return isSealed(plain) ? undefined : plain ?? undefined;
  }

  setSetting(key: string, value: string): void {
    if (!this.db) throw new Error('Database not initialized');
    
    const stored = SECRET_SETTINGS.has(key) ? this.seal(value) ?? '' : value;
    this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, stored]);
  }

  getAllSettings(): Record<string, string> {
    if (!this.db) throw new Error('Database not initialized');
    
    const result = this.db.exec('SELECT key, value FROM settings');
    if (result.length === 0) return {};
    
    const settings: Record<string, string> = {};
    for (const row of result[0].values) {
      const key = row[0] as string;
      if (SECRET_SETTINGS.has(key)) {
        const value = this.getSetting(key);
        if (value !== undefined) settings[key] = value;
      } else {
        settings[key] = row[1] as string;
      }
    }
    return settings;
  }
  getOldLogsStats(retentionDays: number): number {
    if (!this.db) throw new Error('Database not initialized');
    
    const beforeDate = new Date();
    beforeDate.setDate(beforeDate.getDate() - retentionDays);
    
    const result = this.db.exec(
      'SELECT COUNT(*) FROM server_activities WHERE timestamp < ?',
      [storedTime(beforeDate)]
    );
    
    return result[0]?.values[0]?.[0] as number || 0;
  }
}
