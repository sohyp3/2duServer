/** Outside calendars (an .ics link from Google, Outlook, Apple, Calendly, a booking
 *  system...) shown inside 2du. Each subscription owns one 2du calendar record for its
 *  name and colour. The link itself stays on the server, because it is a secret. */
import type { Database } from 'bun:sqlite';
import {
  fetchIcs,
  normalizeIcsUrl,
  parseIcs,
  type Fetcher,
  type IcsEvent,
  type Resolver,
} from './ics';
import { readPrefs } from './prefs';
import { HttpError } from './security';
import type { createStore } from './store';

type Store = ReturnType<typeof createStore>;
const DAY = 86_400_000;
export const REFRESH_MS = 15 * 60_000;

export interface Subscription {
  calendar_id: string;
  name: string;
  color: string;
  /** Host only, e.g. calendar.google.com. The full link is never sent back. */
  host: string;
  last_fetch: string | null;
  last_error: string | null;
  events: number;
}

export function initSubscriptions(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS subscriptions(
      user_id TEXT NOT NULL REFERENCES users(id),
      calendar_id TEXT NOT NULL,
      url TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_fetch TEXT,
      last_error TEXT,
      events TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY(user_id, calendar_id));`);
}

interface Row {
  user_id: string;
  calendar_id: string;
  url: string;
  last_fetch: string | null;
  last_error: string | null;
  events: string;
}

export function createSubscriptions(
  db: Database,
  store: Store,
  deps: { resolve?: Resolver; fetcher?: Fetcher } = {}
) {
  initSubscriptions(db);
  const rows = (uid: string) =>
    db.query('SELECT * FROM subscriptions WHERE user_id=?').all(uid) as Row[];
  const one = (uid: string, id: string) =>
    db
      .query('SELECT * FROM subscriptions WHERE user_id=? AND calendar_id=?')
      .get(uid, id) as Row | null;

  function view(uid: string, r: Row): Subscription {
    const cal = store.get(uid, 'calendars', r.calendar_id);
    return {
      calendar_id: r.calendar_id,
      name: (cal?.name as string) ?? 'Outside calendar',
      color: (cal?.color as string) ?? '#8a8f98',
      host: new URL(r.url).host,
      last_fetch: r.last_fetch,
      last_error: r.last_error,
      events: (JSON.parse(r.events) as unknown[]).length,
    };
  }

  /** Downloads and stores one subscription. Never throws; errors land in last_error. */
  async function refresh(uid: string, calendarId: string): Promise<void> {
    const r = one(uid, calendarId);
    if (!r) return;
    const now = new Date();
    try {
      const text = await fetchIcs(r.url, deps.resolve, deps.fetcher);
      const events = parseIcs(text, {
        from: new Date(now.getTime() - 60 * DAY),
        to: new Date(now.getTime() + 365 * DAY),
        tz: readPrefs(db, uid).tz,
      });
      db.query(
        'UPDATE subscriptions SET events=?, last_fetch=?, last_error=NULL WHERE user_id=? AND calendar_id=?'
      ).run(JSON.stringify(events), now.toISOString(), uid, calendarId);
    } catch (e) {
      const message =
        e instanceof Error && e.message
          ? e.message.slice(0, 200)
          : 'Could not read that calendar';
      db.query(
        'UPDATE subscriptions SET last_fetch=?, last_error=? WHERE user_id=? AND calendar_id=?'
      ).run(now.toISOString(), message, uid, calendarId);
    }
  }

  return {
    list: (uid: string) => rows(uid).map((r) => view(uid, r)),

    async create(
      uid: string,
      body: Record<string, unknown>
    ): Promise<Subscription> {
      const url =
        typeof body.url === 'string' ? normalizeIcsUrl(body.url) : null;
      if (!url)
        throw new HttpError(400, 'Paste the calendar’s .ics or webcal:// link');
      const name =
        typeof body.name === 'string' && body.name.trim()
          ? body.name.trim().slice(0, 100)
          : 'Outside calendar';
      const color =
        typeof body.color === 'string' && /^#[0-9a-f]{6}$/i.test(body.color)
          ? body.color
          : '#8a8f98';
      if (rows(uid).length >= 10)
        throw new HttpError(409, 'You can add up to 10 outside calendars');
      if (rows(uid).some((r) => r.url === url))
        throw new HttpError(409, 'That calendar is already added');
      // Check the link before creating anything, so a typo doesn't leave an empty calendar.
      let events: IcsEvent[];
      const now = new Date();
      try {
        events = parseIcs(await fetchIcs(url, deps.resolve, deps.fetcher), {
          from: new Date(now.getTime() - 60 * DAY),
          to: new Date(now.getTime() + 365 * DAY),
          tz: readPrefs(db, uid).tz,
        });
      } catch (e) {
        throw new HttpError(
          400,
          e instanceof Error && e.message
            ? e.message
            : 'Could not read that calendar'
        );
      }
      const { data } = store.save(uid, 'calendars', null, { name, color });
      const id = data.id as string;
      db.query(
        'INSERT INTO subscriptions(user_id,calendar_id,url,created_at,last_fetch,events) VALUES(?,?,?,?,?,?)'
      ).run(
        uid,
        id,
        url,
        now.toISOString(),
        now.toISOString(),
        JSON.stringify(events)
      );
      return view(uid, one(uid, id)!);
    },

    remove(uid: string, calendarId: string) {
      const r = one(uid, calendarId);
      if (!r) throw new HttpError(404, 'Not found');
      db.query(
        'DELETE FROM subscriptions WHERE user_id=? AND calendar_id=?'
      ).run(uid, calendarId);
      // The calendar record only exists for the subscription; drop it unless tasks moved into it.
      if (
        store.get(uid, 'calendars', calendarId) &&
        !store.list(uid, 'todos', { calendar_id: calendarId }).length
      )
        store.remove(uid, 'calendars', calendarId);
    },

    async refreshNow(uid: string, calendarId: string): Promise<Subscription> {
      if (!one(uid, calendarId)) throw new HttpError(404, 'Not found');
      await refresh(uid, calendarId);
      return view(uid, one(uid, calendarId)!);
    },

    /** Occurrences overlapping [from, to] across the user's outside calendars. */
    events(
      uid: string,
      opts: { from?: string; to?: string; calendar_id?: string } = {}
    ) {
      const out: (IcsEvent & { calendar_id: string })[] = [];
      for (const r of rows(uid)) {
        if (opts.calendar_id && r.calendar_id !== opts.calendar_id) continue;
        // Deleted calendar: the subscription stays hidden until it is removed.
        if (!store.get(uid, 'calendars', r.calendar_id)) continue;
        for (const e of JSON.parse(r.events) as IcsEvent[]) {
          if (opts.from && e.end < opts.from) continue;
          if (opts.to && e.start > opts.to) continue;
          out.push({ ...e, calendar_id: r.calendar_id });
        }
      }
      return out.sort((a, b) =>
        a.start < b.start ? -1 : a.start > b.start ? 1 : 0
      );
    },

    /** Refreshes up to `limit` subscriptions not fetched for REFRESH_MS. */
    async refreshDue(now = new Date(), limit = 10): Promise<number> {
      const due = db
        .query(
          'SELECT user_id, calendar_id FROM subscriptions WHERE last_fetch IS NULL OR last_fetch < ? ORDER BY last_fetch LIMIT ?'
        )
        .all(
          new Date(now.getTime() - REFRESH_MS).toISOString(),
          limit
        ) as Row[];
      for (const r of due) await refresh(r.user_id, r.calendar_id);
      return due.length;
    },
  };
}
