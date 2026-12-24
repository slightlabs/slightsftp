/** The configuration database: rules for automatic actions (see db/core.ts for the layers). */
import { Columns, rowObject } from '../sqlite';
import { Automation } from '../types';
import { PortalUploadStore } from './portal-uploads';

const FIELDS = ['name', 'enabled', 'trigger', 'action', 'usernameFilter', 'folder', 'filePattern', 'targetFolder', 'onConflict', 'olderThanDays', 'intervalHours'] as const;

export abstract class AutomationStore extends PortalUploadStore {
  private automationValues(rule: Automation): Array<string | number | null> {
    return FIELDS.map(field => {
      const value = rule[field];
      return typeof value === 'boolean' ? (value ? 1 : 0) : value ?? null;
    });
  }

  createAutomation(rule: Automation): number {
    const db = this.requireDb();
    db.run(`INSERT INTO automations (${FIELDS.join(', ')}, createdAt) VALUES (${FIELDS.map(() => '?').join(', ')}, ?)`,
      [...this.automationValues(rule), rule.createdAt ?? new Date().toISOString()]);
    return db.exec('SELECT last_insert_rowid() as id')[0].values[0][0] as number;
  }

  /** Replace a rule's fields (its history stays). */
  updateAutomation(id: number, rule: Automation): void {
    this.requireDb().run(`UPDATE automations SET ${FIELDS.map(f => `${f} = ?`).join(', ')} WHERE id = ?`, [...this.automationValues(rule), id]);
  }

  /** Count the time to the next run from now, as for a new rule. */
  restartAutomationClock(id: number): void {
    this.requireDb().run('UPDATE automations SET createdAt = ?, lastRunAt = NULL, lastResult = NULL WHERE id = ?', [new Date().toISOString(), id]);
  }

  deleteAutomation(id: number): void {
    this.requireDb().run('DELETE FROM automations WHERE id = ?', [id]);
  }

  getAutomation(id: number): Automation | undefined {
    return this.queryAutomations('SELECT * FROM automations WHERE id = ?', [id])[0];
  }

  /** Every rule, in the order they run. */
  listAutomations(): Automation[] {
    return this.queryAutomations('SELECT * FROM automations ORDER BY id', []);
  }

  recordAutomationRun(id: number, result: string, at = new Date()): void {
    if (!this.db) return;
    this.db.run('UPDATE automations SET lastResult = ?, lastRunAt = ? WHERE id = ?', [result, at.toISOString(), id]);
  }

  private queryAutomations(sql: string, params: unknown[]): Automation[] {
    const result = this.requireDb().exec(sql, params);
    if (!result.length) return [];
    return result[0].values.map(row => {
      const rule = rowObject<Columns<Automation>>(result[0].columns, row);
      return { ...rule, enabled: rule.enabled === 1 } as Automation;
    });
  }
}
