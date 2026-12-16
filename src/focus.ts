/** The focus timer, one per account. The app keeps its own copy so it works offline, pushes
 *  it with `fromDevice`, and reads this one on every sync; agents use start/adjust/stop/done.
 *  It is not a synced record: older apps reject record types they don't know. */
import type { Database } from 'bun:sqlite';
import { exactFields, HttpError } from './security';
import type { createStore } from './store';

export interface FocusSession {
  todo_id: string;
  name: string;
  /** When the timer reaches zero, UTC ISO. */
  ends_at: string;
  /** Planned length. */
  minutes: number;
  /** The task's status before the start; stopping puts it back. */
  prev_status: string;
}
export interface FocusState {
  /** Goes up with every change, so a device knows when to take this copy. */
  rev: number;
  session: FocusSession | null;
}

const MIN = 60_000;
const DEFAULT_MINUTES = 25;
const MAX_MINUTES = 1440;
const STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'];

export function createFocusTable(db: Database) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS focus(user_id TEXT PRIMARY KEY REFERENCES users(id), rev INTEGER NOT NULL, session TEXT, changed_at TEXT NOT NULL)',
  );
}

const isoDate = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^\d{4}-/.test(v) &&
  Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString() === v;

function validSession(v: unknown): FocusSession {
  const s = v as FocusSession;
  if (!s || typeof s !== 'object' || Array.isArray(s))
    throw new HttpError(400, 'Invalid focus session');
  exactFields(v as Record<string, unknown>, [
    'todo_id',
    'name',
    'ends_at',
    'minutes',
    'prev_status',
  ]);
  if (
    typeof s.todo_id !== 'string' ||
    !/^[\w-]{1,128}$/.test(s.todo_id) ||
    typeof s.name !== 'string' ||
    s.name.length > 500 ||
    !isoDate(s.ends_at) ||
    typeof s.minutes !== 'number' ||
    !(s.minutes > 0 && s.minutes <= MAX_MINUTES * 2) ||
    !STATUSES.includes(s.prev_status)
  )
    throw new HttpError(400, 'Invalid focus session');
  return s;
}

export function createFocus(
  db: Database,
  store: ReturnType<typeof createStore>,
) {
  const row = (uid: string) =>
    db.query('SELECT * FROM focus WHERE user_id=?').get(uid) as {
      rev: number;
      session: string | null;
      changed_at: string;
    } | null;

  function write(
    uid: string,
    session: FocusSession | null,
    at = new Date().toISOString(),
  ): FocusState {
    const rev = (row(uid)?.rev ?? 0) + 1;
    db.query(
      'INSERT OR REPLACE INTO focus(user_id,rev,session,changed_at) VALUES(?,?,?,?)',
    ).run(uid, rev, session && JSON.stringify(session), at);
    return { rev, session };
  }

  function get(uid: string): FocusState {
    const r = row(uid);
    if (!r) return { rev: 0, session: null };
    if (!r.session) return { rev: r.rev, session: null };
    const session = JSON.parse(r.session) as FocusSession;
    // The task was finished or deleted somewhere else. One the server hasn't seen yet
    // (created offline) keeps its timer.
    const state = store.state(uid, 'todos', session.todo_id);
    const over =
      state === 'deleted' ||
      (state !== 'missing' &&
        ['completed', 'cancelled'].includes(String(state.status)));
    return over ? write(uid, null) : { rev: r.rev, session };
  }

  /** Puts the task back the way it was before the timer. */
  function restore(uid: string, s: FocusSession, actor: string) {
    const todo = store.get(uid, 'todos', s.todo_id);
    if (todo?.status === 'in_progress' && s.prev_status !== 'in_progress')
      store.save(uid, 'todos', s.todo_id, { status: s.prev_status }, actor);
  }

  const need = (uid: string) => {
    const { session } = get(uid);
    if (!session) throw new HttpError(409, 'No focus session is running');
    return session;
  };
  const tx = <A extends unknown[]>(fn: (...args: A) => FocusState) =>
    db.transaction(fn) as (...args: A) => FocusState;

  return {
    get,
    start: tx((uid: string, body: Record<string, unknown>, actor: string) => {
      exactFields(body, ['todo_id', 'minutes']);
      const { todo_id, minutes } = body;
      if (
        minutes != null &&
        !(
          Number.isInteger(minutes) &&
          Number(minutes) >= 1 &&
          Number(minutes) <= MAX_MINUTES
        )
      )
        throw new HttpError(400, 'minutes must be 1 to 1440');
      const todo =
        typeof todo_id === 'string' ? store.get(uid, 'todos', todo_id) : null;
      if (!todo) throw new HttpError(404, 'Task not found');
      if (todo.status === 'completed' || todo.status === 'cancelled')
        throw new HttpError(409, 'This task is already closed');
      const current = get(uid);
      if (current.session?.todo_id === todo_id) return current;
      if (current.session) restore(uid, current.session, actor);
      const length = Math.min(
        Number(minutes) || Number(todo.time_needed) || DEFAULT_MINUTES,
        MAX_MINUTES,
      );
      if (todo.status !== 'in_progress')
        store.save(
          uid,
          'todos',
          todo_id as string,
          { status: 'in_progress' },
          actor,
        );
      return write(uid, {
        todo_id: todo_id as string,
        name: String(todo.name),
        ends_at: new Date(Date.now() + length * MIN).toISOString(),
        minutes: length,
        prev_status: String(todo.status),
      });
    }),
    /** Same rule as the app's ±5: after time is up, adding counts from now. */
    adjust: tx((uid: string, body: Record<string, unknown>) => {
      exactFields(body, ['delta_minutes']);
      const delta = body.delta_minutes as number;
      if (!Number.isInteger(delta) || !delta || Math.abs(delta) > 600)
        throw new HttpError(400, 'delta_minutes must be -600 to 600');
      const s = need(uid),
        now = Date.now(),
        end = Date.parse(s.ends_at);
      const ends = Math.max(Math.max(end, now) + delta * MIN, now + MIN);
      const elapsed = s.minutes * MIN - (end - now);
      const minutes = Math.max(1, (elapsed + ends - now) / MIN);
      if (minutes > MAX_MINUTES)
        throw new HttpError(400, 'A session can last up to 24 hours');
      return write(uid, {
        ...s,
        ends_at: new Date(ends).toISOString(),
        minutes,
      });
    }),
    stop: tx((uid: string, actor: string) => {
      restore(uid, need(uid), actor);
      return write(uid, null);
    }),
    done: tx((uid: string, actor: string) => {
      const s = need(uid);
      if (store.get(uid, 'todos', s.todo_id))
        store.save(uid, 'todos', s.todo_id, { status: 'completed' }, actor);
      return write(uid, null);
    }),
    /** What the app did while this server wasn't looking. The later change wins; the app
     *  updates the task itself. */
    fromDevice: tx((uid: string, body: Record<string, unknown>) => {
      exactFields(body, ['session', 'changed_at']);
      if (!isoDate(body.changed_at))
        throw new HttpError(400, 'Invalid changed_at');
      const session = body.session === null ? null : validSession(body.session);
      const at =
        Date.parse(body.changed_at) > Date.now()
          ? new Date().toISOString()
          : body.changed_at;
      const old = row(uid);
      if (old && old.changed_at > at) return get(uid);
      write(uid, session, at);
      return get(uid);
    }),
  };
}
