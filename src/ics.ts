/** Reads an outside calendar (.ics) into plain event occurrences.
 *  Handles all-day and timed events, TZID (IANA or common Windows names), RRULE
 *  (DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY),
 *  EXDATE, RECURRENCE-ID overrides and cancelled events. */
import { zonedToUtc } from './tz';

export interface IcsEvent {
  /** Stable per occurrence: `<uid>/<start>`. */
  id: string;
  title: string;
  start: string;
  end: string;
  all_day: boolean;
  location: string | null;
  description: string | null;
}

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

const DAY = 86_400_000;
const MAX_PER_EVENT = 1000;
const MAX_EVENTS = 5000;

const WINDOWS_TZ: Record<string, string> = {
  'arab standard time': 'Asia/Riyadh',
  'arabian standard time': 'Asia/Dubai',
  'arabic standard time': 'Asia/Baghdad',
  'egypt standard time': 'Africa/Cairo',
  'turkey standard time': 'Europe/Istanbul',
  'gmt standard time': 'Europe/London',
  'greenwich standard time': 'Atlantic/Reykjavik',
  'w. europe standard time': 'Europe/Berlin',
  'central europe standard time': 'Europe/Budapest',
  'romance standard time': 'Europe/Paris',
  'e. europe standard time': 'Europe/Chisinau',
  'russian standard time': 'Europe/Moscow',
  'india standard time': 'Asia/Kolkata',
  'pakistan standard time': 'Asia/Karachi',
  'china standard time': 'Asia/Shanghai',
  'tokyo standard time': 'Asia/Tokyo',
  'singapore standard time': 'Asia/Singapore',
  'aus eastern standard time': 'Australia/Sydney',
  'eastern standard time': 'America/New_York',
  'central standard time': 'America/Chicago',
  'mountain standard time': 'America/Denver',
  'pacific standard time': 'America/Los_Angeles',
  utc: 'UTC',
};

function validZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function unescapeText(s: string): string {
  return s.replace(/\\([\\;,nN])/g, (_, c) =>
    c === 'n' || c === 'N' ? '\n' : c
  );
}

function parseLines(text: string): Prop[] {
  const unfolded = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n[ \t]/g, '');
  const out: Prop[] = [];
  for (const line of unfolded.split('\n')) {
    if (!line) continue;
    // The value starts at the first ':' outside a quoted parameter.
    let i = 0,
      quoted = false;
    for (; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') quoted = !quoted;
      else if (ch === ':' && !quoted) break;
    }
    if (i >= line.length) continue;
    const [name, ...rawParams] = line.slice(0, i).split(';');
    const params: Record<string, string> = {};
    for (const p of rawParams) {
      const eq = p.indexOf('=');
      if (eq > 0)
        params[p.slice(0, eq).toUpperCase()] = p
          .slice(eq + 1)
          .replace(/^"|"$/g, '');
    }
    out.push({ name: name.toUpperCase(), params, value: line.slice(i + 1) });
  }
  return out;
}

/** A local wall time: date `YYYY-MM-DD`, time `HH:MM:SS`, and how to turn it into UTC. */
interface Wall {
  date: string;
  time: string | null; // null = all-day
  zone: 'utc' | 'floating' | string;
}

function parseDateValue(
  value: string,
  params: Record<string, string>
): Wall | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(
    value.trim()
  );
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (!m[4] || params.VALUE === 'DATE')
    return { date, time: null, zone: 'floating' };
  const time = `${m[4]}:${m[5]}:${m[6] ?? '00'}`;
  if (m[7]) return { date, time, zone: 'utc' };
  return { date, time, zone: params.TZID ?? 'floating' };
}

export function createZoneResolver(fallback: string, vtz: Map<string, number>) {
  return (wall: Wall): number => {
    if (wall.time === null) {
      // All-day: midnight in the fallback (the user's) zone.
      return zonedToUtc(wall.date, '00:00', fallback).getTime();
    }
    const hm = wall.time.slice(0, 5);
    const sec = +wall.time.slice(6, 8) * 1000;
    if (wall.zone === 'utc') return Date.parse(`${wall.date}T${wall.time}Z`);
    let zone = wall.zone === 'floating' ? fallback : wall.zone;
    // Some feeds prefix TZID with a path, e.g. /mozilla.org/.../Europe/Berlin.
    const tail = zone.match(/[A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?$/)?.[0];
    if (!validZone(zone)) {
      const mapped = WINDOWS_TZ[zone.toLowerCase()];
      if (mapped) zone = mapped;
      else if (tail && validZone(tail)) zone = tail;
      else {
        const offset = vtz.get(wall.zone);
        const base = Date.parse(`${wall.date}T${wall.time}Z`);
        return offset !== undefined ? base - offset : base;
      }
    }
    return zonedToUtc(wall.date, hm, zone).getTime() + sec;
  };
}

const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY)
    .toISOString()
    .slice(0, 10);
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function daysInMonth(y: number, m: number) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Wall dates of a recurring event, starting at `first`, in order. */
function expandDates(
  first: string,
  rule: Record<string, string>,
  untilMs: number | null,
  toDate: string,
  toMs: (date: string) => number
): string[] {
  const freq = rule.FREQ;
  const interval = Math.max(1, +(rule.INTERVAL ?? 1) || 1);
  const count = rule.COUNT ? +rule.COUNT : Infinity;
  const byDay = rule.BYDAY
    ? rule.BYDAY.split(',').map((d) => d.trim().toUpperCase())
    : [];
  const byMonthDay = rule.BYMONTHDAY
    ? rule.BYMONTHDAY.split(',').map(Number)
    : [];
  const out: string[] = [];
  const push = (d: string) => {
    if (d < first) return true;
    if (out.length >= count || out.length >= MAX_PER_EVENT) return false;
    if (d > toDate) return false;
    if (untilMs !== null && toMs(d) > untilMs) return false;
    out.push(d);
    return true;
  };
  const [fy, fm, fd] = first.split('-').map(Number);
  if (freq === 'DAILY') {
    for (let d = first; ; d = addDays(d, interval)) {
      if (
        byDay.length &&
        !byDay.some((b) => b.slice(-2) === DAYS[weekday(d)])
      ) {
        if (d > toDate) break;
        continue;
      }
      if (!push(d)) break;
    }
  } else if (freq === 'WEEKLY') {
    const wkst = DAYS.indexOf(rule.WKST ?? 'MO');
    const days = (byDay.length ? byDay : [DAYS[weekday(first)]])
      .map((b) => DAYS.indexOf(b.slice(-2)))
      .filter((n) => n >= 0)
      .sort((a, b) => ((a - wkst + 7) % 7) - ((b - wkst + 7) % 7));
    let weekStart = addDays(first, -((weekday(first) - wkst + 7) % 7));
    outer: for (
      let guard = 0;
      guard < 5000;
      guard++, weekStart = addDays(weekStart, 7 * interval)
    ) {
      for (const wd of days) {
        const d = addDays(weekStart, (wd - wkst + 7) % 7);
        if (!push(d)) break outer;
      }
    }
  } else if (freq === 'MONTHLY' || freq === 'YEARLY') {
    const months = freq === 'YEARLY' ? 12 * interval : interval;
    const byMonth = rule.BYMONTH ? rule.BYMONTH.split(',').map(Number) : [];
    outer: for (let k = 0; k < 2000; k++) {
      const total = fm - 1 + k * months;
      const y = fy + Math.floor(total / 12);
      const monthsToCheck =
        freq === 'YEARLY' && byMonth.length ? byMonth : [(total % 12) + 1];
      for (const m of monthsToCheck) {
        const dim = daysInMonth(y, m);
        const ym = `${y}-${String(m).padStart(2, '0')}`;
        let dates: number[] = [];
        if (byMonthDay.length)
          dates = byMonthDay
            .map((n) => (n < 0 ? dim + n + 1 : n))
            .filter((n) => n >= 1 && n <= dim);
        else if (byDay.length) {
          for (const b of byDay) {
            const wd = DAYS.indexOf(b.slice(-2));
            const ord = b.length > 2 ? parseInt(b.slice(0, -2), 10) : 0;
            const all: number[] = [];
            for (let day = 1; day <= dim; day++)
              if (weekday(`${ym}-${String(day).padStart(2, '0')}`) === wd)
                all.push(day);
            if (!ord) dates.push(...all);
            else {
              const pick = ord > 0 ? all[ord - 1] : all[all.length + ord];
              if (pick) dates.push(pick);
            }
          }
        } else if (fd <= dim) dates = [fd];
        dates = [...new Set(dates)].sort((a, b) => a - b);
        let firstOfMonth = `${ym}-01`;
        if (firstOfMonth > toDate) break outer;
        for (const day of dates)
          if (!push(`${ym}-${String(day).padStart(2, '0')}`)) break outer;
      }
    }
  } else return [first];
  return out;
}

function parseDuration(v: string): number | null {
  const m =
    /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
      v.trim()
    );
  if (!m) return null;
  const ms =
    ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 24 * 3600 +
      +(m[4] ?? 0) * 3600 +
      +(m[5] ?? 0) * 60 +
      +(m[6] ?? 0)) *
    1000;
  return m[1] === '-' ? -ms : ms;
}

/** Occurrences that overlap [from, to], sorted by start. `tz` is the user's zone, used
 *  for all-day and floating times. */
export function parseIcs(
  text: string,
  opts: { from: Date; to: Date; tz: string }
): IcsEvent[] {
  const props = parseLines(text);
  if (
    !props.some(
      (p) => p.name === 'BEGIN' && p.value.toUpperCase() === 'VCALENDAR'
    )
  )
    throw new Error('Not a calendar file');
  // VTIMEZONE fallbacks: TZID -> standard offset in ms.
  const vtz = new Map<string, number>();
  const events: Prop[][] = [];
  let current: Prop[] | null = null;
  let tzid: string | null = null;
  let inStandard = false;
  let depth = 0;
  for (const p of props) {
    if (p.name === 'BEGIN') {
      const what = p.value.toUpperCase();
      if (what === 'VEVENT' && depth === 0) current = [];
      else if (current) depth++;
      if (what === 'VTIMEZONE') tzid = null;
      if (what === 'STANDARD') inStandard = true;
      continue;
    }
    if (p.name === 'END') {
      const what = p.value.toUpperCase();
      if (what === 'VEVENT' && current && depth === 0) {
        events.push(current);
        current = null;
      } else if (current && depth > 0) depth--;
      if (what === 'STANDARD') inStandard = false;
      continue;
    }
    if (current) {
      if (depth === 0) current.push(p);
      continue;
    }
    if (p.name === 'TZID') tzid = p.value;
    if (inStandard && tzid && p.name === 'TZOFFSETTO') {
      const m = /^([+-])(\d{2})(\d{2})/.exec(p.value);
      if (m)
        vtz.set(tzid, (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]) * 60_000);
    }
  }
  const toUtc = createZoneResolver(opts.tz, vtz);
  const fromMs = opts.from.getTime(),
    toMs = opts.to.getTime();
  const toDate = new Date(toMs + 2 * DAY).toISOString().slice(0, 10);

  // Overrides: uid -> original-start-ms -> props (or 'cancelled').
  const overrides = new Map<string, Map<number, Prop[]>>();
  const masters: Prop[][] = [];
  for (const ev of events) {
    const uid = ev.find((p) => p.name === 'UID')?.value ?? '';
    const rid = ev.find((p) => p.name === 'RECURRENCE-ID');
    if (rid) {
      const w = parseDateValue(rid.value, rid.params);
      if (!w) continue;
      if (!overrides.has(uid)) overrides.set(uid, new Map());
      overrides.get(uid)!.set(toUtc(w), ev);
    } else masters.push(ev);
  }

  const out: IcsEvent[] = [];
  const emit = (
    ev: Prop[],
    uid: string,
    startMs: number,
    lengthMs: number,
    allDay: boolean
  ) => {
    const status = ev.find((p) => p.name === 'STATUS')?.value.toUpperCase();
    if (status === 'CANCELLED') return;
    const endMs = startMs + Math.max(lengthMs, 0);
    if (endMs < fromMs || startMs > toMs) return;
    const get = (n: string) => {
      const v = ev.find((p) => p.name === n)?.value;
      return v ? unescapeText(v).slice(0, 2000) : null;
    };
    const start = new Date(startMs).toISOString();
    out.push({
      id: `${uid}/${start}`,
      title: (get('SUMMARY') ?? 'Busy').slice(0, 500),
      start,
      end: new Date(endMs).toISOString(),
      all_day: allDay,
      location: get('LOCATION'),
      description: get('DESCRIPTION'),
    });
  };
  const span = (ev: Prop[], start: Wall, startMs: number): number => {
    const dtend = ev.find((p) => p.name === 'DTEND');
    const dur = ev.find((p) => p.name === 'DURATION');
    if (dtend) {
      const w = parseDateValue(dtend.value, dtend.params);
      if (w) return toUtc(w) - startMs;
    }
    if (dur) {
      const d = parseDuration(dur.value);
      if (d !== null) return d;
    }
    return start.time === null ? DAY : 0;
  };

  for (const ev of masters) {
    if (out.length >= MAX_EVENTS) break;
    const uid = ev.find((p) => p.name === 'UID')?.value ?? crypto.randomUUID();
    const dtstart = ev.find((p) => p.name === 'DTSTART');
    if (!dtstart) continue;
    const start = parseDateValue(dtstart.value, dtstart.params);
    if (!start) continue;
    const startMs = toUtc(start);
    const length = span(ev, start, startMs);
    const allDay = start.time === null;
    const rruleProp = ev.find((p) => p.name === 'RRULE');
    const own = overrides.get(uid);
    if (!rruleProp) {
      emit(own?.get(startMs) ?? ev, uid, startMs, length, allDay);
      continue;
    }
    const rule: Record<string, string> = {};
    for (const part of rruleProp.value.split(';')) {
      const [k, v] = part.split('=');
      if (k && v) rule[k.toUpperCase()] = v;
    }
    let untilMs: number | null = null;
    if (rule.UNTIL) {
      const w = parseDateValue(rule.UNTIL, {});
      if (w)
        untilMs =
          w.time === null
            ? toUtc({
                ...w,
                time: '23:59:59',
                zone: start.zone === 'utc' ? 'utc' : start.zone,
              })
            : toUtc(w);
    }
    const exdates = new Set<number>();
    for (const p of ev.filter((x) => x.name === 'EXDATE'))
      for (const v of p.value.split(',')) {
        const w = parseDateValue(v, { ...dtstart.params, ...p.params });
        if (w)
          exdates.add(
            toUtc(
              w.time === null && start.time
                ? { ...w, time: start.time, zone: start.zone }
                : w
            )
          );
      }
    const occStart = (d: string) => toUtc({ ...start, date: d });
    for (const d of expandDates(start.date, rule, untilMs, toDate, occStart)) {
      const s = occStart(d);
      if (exdates.has(s)) continue;
      const override = own?.get(s);
      if (override) {
        const os = override.find((p) => p.name === 'DTSTART');
        const ow = os && parseDateValue(os.value, os.params);
        if (ow) {
          const oms = toUtc(ow);
          emit(override, uid, oms, span(override, ow, oms), ow.time === null);
          continue;
        }
      }
      emit(ev, uid, s, length, allDay);
      if (out.length >= MAX_EVENTS) break;
    }
  }
  return out.sort((a, b) =>
    a.start < b.start ? -1 : a.start > b.start ? 1 : 0
  );
}

/** Private, loopback, link-local and other non-public addresses. */
export function privateAddress(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v4);
  if (m) {
    const [a, b] = [+m[1], +m[2]];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  return (
    v6 === '::' ||
    v6 === '::1' ||
    v6.startsWith('fc') ||
    v6.startsWith('fd') ||
    v6.startsWith('fe8') ||
    v6.startsWith('fe9') ||
    v6.startsWith('fea') ||
    v6.startsWith('feb') ||
    v6.startsWith('ff')
  );
}

/** Normalises what people paste: webcal:// becomes https://. Returns null if unusable. */
export function normalizeIcsUrl(raw: string): string | null {
  let s = raw.trim();
  if (/^webcals?:\/\//i.test(s)) s = s.replace(/^webcals?:\/\//i, 'https://');
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (s.length > 2000) return null;
  return url.toString();
}

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export type Resolver = (host: string) => Promise<string[]>;

const defaultResolver: Resolver = async (host) => {
  const { lookup } = await import('node:dns/promises');
  return (await lookup(host, { all: true })).map((a) => a.address);
};

/** Downloads an .ics file from a public address: 10 s, 3 MB, at most 3 redirects. */
export async function fetchIcs(
  rawUrl: string,
  resolve: Resolver = defaultResolver,
  fetcher: Fetcher = (u, i) => globalThis.fetch(u, i)
): Promise<string> {
  let url = rawUrl;
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:')
      throw new Error('Only web links work');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const addrs = /^[\d.]+$|:/.test(host) ? [host] : await resolve(host);
    if (!addrs.length || addrs.some(privateAddress))
      throw new Error('That address is not on the public internet');
    const res = await fetcher(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: {
        Accept: 'text/calendar, */*;q=0.5',
        'User-Agent': '2du-calendar/1.0',
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location');
      if (!next) throw new Error('The calendar link redirected nowhere');
      url = new URL(next, url).toString();
      continue;
    }
    if (!res.ok) throw new Error(`The calendar link returned ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 3_000_000) {
        await reader.cancel();
        throw new Error('That calendar is too big (over 3 MB)');
      }
      chunks.push(value);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  }
  throw new Error('The calendar link redirected too many times');
}
