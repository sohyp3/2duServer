/** The change log: who changed what, with before and after, newest first. Each change can be
 *  undone while the fields it touched still hold what it wrote. */
import type { Database } from 'bun:sqlite';
import type { Entity } from './records';
import { HttpError } from './security';
import type { createStore, Row } from './store';

export const KEEP_CHANGES = 300;
/** A bigger batch is a first upload or an import, not edits worth listing one by one. */
export const MAX_LOGGED_BATCH = 200;
const SYSTEM = ['id', 'created_at', 'updated_at'];

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

const same = (a: unknown, b: unknown) =>
  // Synced rows store booleans as 0/1, API rows as true/false.
  (typeof a === 'boolean' ? Number(a) : (a ?? null)) ===
  (typeof b === 'boolean' ? Number(b) : (b ?? null));

export function diffFields(before: Row | null, after: Row | null) {
  const keys = new Set([
    ...Object.keys(before ?? {}),
    ...Object.keys(after ?? {}),
  ]);
  const out: FieldChange[] = [];
  for (const field of keys) {
    if (SYSTEM.includes(field) || same(before?.[field], after?.[field]))
      continue;
    out.push({
      field,
      before: before?.[field] ?? null,
      after: after?.[field] ?? null,
    });
  }
  return out;
}

export function createChangesTable(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id), entity TEXT NOT NULL, record_id TEXT NOT NULL, before TEXT, after TEXT, actor TEXT NOT NULL, at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS changes_user ON changes(user_id,seq);`);
}

/** Called inside the store's write transaction. */
export function logChange(
  db: Database,
  uid: string,
  entity: Entity,
  id: string,
  before: string | null,
  after: string | null,
  actor: string,
) {
  if (entity === 'briefs') return;
  const a = before ? JSON.parse(before) : null,
    b = after ? JSON.parse(after) : null;
  if ((!a && !b) || (a && b && !diffFields(a, b).length)) return;
  db.query(
    'INSERT INTO changes(user_id,entity,record_id,before,after,actor,at) VALUES(?,?,?,?,?,?,?)',
  ).run(uid, entity, id, before, after, actor, new Date().toISOString());
}

export function pruneChanges(db: Database, uid: string) {
  db.query(
    'DELETE FROM changes WHERE user_id=? AND seq NOT IN (SELECT seq FROM changes WHERE user_id=? ORDER BY seq DESC LIMIT ?)',
  ).run(uid, uid, KEEP_CHANGES);
}

const view = (r: any) => {
  const before = r.before ? (JSON.parse(r.before) as Row) : null,
    after = r.after ? (JSON.parse(r.after) as Row) : null;
  const latest = after ?? before!;
  return {
    id: r.seq as number,
    entity: r.entity as Entity,
    record_id: r.record_id as string,
    name: String(latest.name ?? latest.title ?? ''),
    action: !before ? 'created' : !after ? 'deleted' : 'updated',
    by: r.actor as string,
    at: r.at as string,
    fields: diffFields(before, after),
  };
};

export function listChanges(
  db: Database,
  uid: string,
  o: { limit?: number; entity?: string; record_id?: string } = {},
) {
  const where = ['user_id=?'];
  const args: (string | number)[] = [uid];
  if (o.entity) {
    where.push('entity=?');
    args.push(o.entity);
  }
  if (o.record_id) {
    where.push('record_id=?');
    args.push(o.record_id);
  }
  return db
    .query(
      `SELECT * FROM changes WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`,
    )
    .all(...args, o.limit ?? 50)
    .map(view);
}

/** Puts back what one change replaced. Refuses when something changed it again since. */
export function undoChange(
  db: Database,
  store: ReturnType<typeof createStore>,
  uid: string,
  seq: number,
  actor: string,
) {
  const row = db
    .query('SELECT * FROM changes WHERE user_id=? AND seq=?')
    .get(uid, seq) as any;
  if (!row) throw new HttpError(404, 'Not found');
  const entity = row.entity as Entity,
    id = row.record_id as string;
  const before = row.before ? (JSON.parse(row.before) as Row) : null,
    after = row.after ? (JSON.parse(row.after) as Row) : null;
  const current = store.get(uid, entity, id);
  const stale = () =>
    new HttpError(409, 'This was changed again since, so it can’t be undone');
  if (!after) {
    if (current) throw stale();
    store.restore(uid, entity, id, before!, actor);
  } else {
    if (!current) throw stale();
    if (!before) {
      if (diffFields(current, after).length) throw stale();
      store.remove(uid, entity, id, actor);
    } else {
      const fields = diffFields(before, after);
      if (fields.some((f) => !same(current[f.field], f.after))) throw stale();
      store.save(
        uid,
        entity,
        id,
        Object.fromEntries(fields.map((f) => [f.field, f.before])),
        actor,
      );
    }
  }
  return listChanges(db, uid, { limit: 1 })[0];
}
