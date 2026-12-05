import { test, expect, beforeEach, afterEach } from 'bun:test';
import { createApp } from '../src/app';
import {
  fetchIcs,
  normalizeIcsUrl,
  parseIcs,
  privateAddress,
} from '../src/ics';

const GOOGLE = `BEGIN:VCALENDAR\r
PRODID:-//Google Inc//Google Calendar 70.9054//EN\r
VERSION:2.0\r
X-WR-CALNAME:Business\r
BEGIN:VTIMEZONE\r
TZID:Asia/Riyadh\r
BEGIN:STANDARD\r
TZOFFSETFROM:+0300\r
TZOFFSETTO:+0300\r
DTSTART:19700101T000000\r
END:STANDARD\r
END:VTIMEZONE\r
BEGIN:VEVENT\r
DTSTART;TZID=Asia/Riyadh:20260302T100000\r
DTEND;TZID=Asia/Riyadh:20260302T110000\r
RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6\r
EXDATE;TZID=Asia/Riyadh:20260304T100000\r
UID:standup@google.com\r
SUMMARY:Client standup\\, weekly\r
LOCATION:Office\r
END:VEVENT\r
BEGIN:VEVENT\r
DTSTART;TZID=Asia/Riyadh:20260310T120000\r
DTEND;TZID=Asia/Riyadh:20260310T130000\r
RECURRENCE-ID;TZID=Asia/Riyadh:20260309T100000\r
UID:standup@google.com\r
SUMMARY:Client standup (moved)\r
END:VEVENT\r
BEGIN:VEVENT\r
DTSTART;VALUE=DATE:20260305\r
DTEND;VALUE=DATE:20260306\r
UID:allday@google.com\r
SUMMARY:Trade show\r
END:VEVENT\r
BEGIN:VEVENT\r
DTSTART:20260303T080000Z\r
DURATION:PT45M\r
UID:cancelled@google.com\r
STATUS:CANCELLED\r
SUMMARY:Gone\r
END:VEVENT\r
BEGIN:VEVENT\r
DTSTART:20260303T080000Z\r
DTEND:20260303T083000Z\r
UID:long@google.com\r
SUMMARY:A very long title that is folded across several lines because Google fo\r
 lds at seventy five octets\r
END:VEVENT\r
END:VCALENDAR\r
`;

const window = {
  from: new Date('2026-03-01T00:00:00Z'),
  to: new Date('2026-04-01T00:00:00Z'),
  tz: 'Asia/Riyadh',
};

test('parses a Google calendar export', () => {
  const events = parseIcs(GOOGLE, window);
  const standups = events.filter((e) => e.id.startsWith('standup'));
  // 6 occurrences (Mar 2,4,9,11,16,18), minus the EXDATE on the 4th; the 9th is moved.
  expect(standups.map((e) => [e.start, e.title])).toEqual([
    ['2026-03-02T07:00:00.000Z', 'Client standup, weekly'],
    ['2026-03-10T09:00:00.000Z', 'Client standup (moved)'],
    ['2026-03-11T07:00:00.000Z', 'Client standup, weekly'],
    ['2026-03-16T07:00:00.000Z', 'Client standup, weekly'],
    ['2026-03-18T07:00:00.000Z', 'Client standup, weekly'],
  ]);
  expect(standups[0].end).toBe('2026-03-02T08:00:00.000Z');
  expect(standups[0].location).toBe('Office');
  const show = events.find((e) => e.title === 'Trade show')!;
  expect(show.all_day).toBe(true);
  expect(show.start).toBe('2026-03-04T21:00:00.000Z'); // midnight in Riyadh
  expect(events.some((e) => e.title === 'Gone')).toBe(false);
  expect(events.find((e) => e.id.startsWith('long'))!.title).toBe(
    'A very long title that is folded across several lines because Google folds at seventy five octets'
  );
});

test('Windows zone names, monthly BYDAY and UNTIL', () => {
  const ics = `BEGIN:VCALENDAR
BEGIN:VEVENT
UID:m1
DTSTART;TZID=Arab Standard Time:20260101T090000
DTEND;TZID=Arab Standard Time:20260101T093000
RRULE:FREQ=MONTHLY;BYDAY=-1FR;UNTIL=20260430T235959Z
SUMMARY:Month close
END:VEVENT
END:VCALENDAR`;
  const events = parseIcs(ics, {
    from: new Date('2026-01-01T00:00:00Z'),
    to: new Date('2026-12-31T00:00:00Z'),
    tz: 'UTC',
  });
  expect(events.map((e) => e.start)).toEqual([
    '2026-01-30T06:00:00.000Z',
    '2026-02-27T06:00:00.000Z',
    '2026-03-27T06:00:00.000Z',
    '2026-04-24T06:00:00.000Z',
  ]);
});

test('daily rule with interval and an infinite rule stops at the window', () => {
  const ics = `BEGIN:VCALENDAR
BEGIN:VEVENT
UID:d1
DTSTART:20260101T120000Z
DTEND:20260101T121500Z
RRULE:FREQ=DAILY;INTERVAL=2
SUMMARY:Every other day
END:VEVENT
END:VCALENDAR`;
  const events = parseIcs(ics, {
    from: new Date('2026-01-10T00:00:00Z'),
    to: new Date('2026-01-16T00:00:00Z'),
    tz: 'UTC',
  });
  expect(events.map((e) => e.start.slice(0, 10))).toEqual([
    '2026-01-11',
    '2026-01-13',
    '2026-01-15',
  ]);
});

test('rejects files that are not calendars', () => {
  expect(() => parseIcs('<html>nope</html>', window)).toThrow(
    'Not a calendar file'
  );
});

test('normalizeIcsUrl and privateAddress', () => {
  expect(normalizeIcsUrl(' webcal://p01.icloud.com/x.ics ')).toBe(
    'https://p01.icloud.com/x.ics'
  );
  expect(normalizeIcsUrl('ftp://x')).toBeNull();
  expect(normalizeIcsUrl('https://a:b@x.com/c.ics')).toBeNull();
  for (const ip of [
    '127.0.0.1',
    '10.0.0.2',
    '192.168.1.1',
    '172.20.0.1',
    '169.254.169.254',
    '::1',
    'fd00::1',
    '::ffff:127.0.0.1',
  ])
    expect(privateAddress(ip)).toBe(true);
  expect(privateAddress('142.250.74.46')).toBe(false);
});

test('fetchIcs refuses private addresses, including after a redirect', async () => {
  const resolve = async (h: string) =>
    h === 'evil.test' ? ['10.0.0.5'] : ['93.184.216.34'];
  await expect(
    fetchIcs('http://evil.test/a.ics', resolve, async () => new Response(''))
  ).rejects.toThrow('not on the public internet');
  await expect(
    fetchIcs('https://ok.test/a.ics', resolve, async (u) =>
      String(u).includes('ok.test')
        ? new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1/x' },
          })
        : new Response('')
    )
  ).rejects.toThrow('not on the public internet');
});

// --- API ---

let app: ReturnType<typeof createApp>;
let alice: string;
let feedText = GOOGLE;
const request = async (
  path: string,
  method = 'GET',
  body?: unknown,
  auth = alice
) => {
  const response = await app.fetch(
    new Request(`http://localhost/v1/${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );
  return { status: response.status, body: await response.json() };
};

beforeEach(async () => {
  feedText = GOOGLE;
  app = createApp(
    ':memory:',
    { allowRegistration: true },
    {
      resolve: async () => ['93.184.216.34'],
      fetcher: async (u) =>
        String(u).includes('missing')
          ? new Response('nope', { status: 404 })
          : new Response(feedText),
    }
  );
  alice = (
    await request(
      'auth/register',
      'POST',
      { username: 'alice', password: 'long-test-password' },
      ''
    )
  ).body.token;
});
afterEach(() => app.db.close());

test('subscribe, list events, refresh, remove', async () => {
  const bad = await request('subscriptions', 'POST', {
    url: 'https://x.test/missing.ics',
    name: 'X',
  });
  expect(bad.status).toBe(400);
  expect(bad.body.error).toContain('404');
  expect((await request('calendars')).body).toEqual([]);

  const sub = await request('subscriptions', 'POST', {
    url: 'webcal://calendar.google.com/calendar/ical/secret/basic.ics',
    name: 'Business',
    color: '#336699',
  });
  expect(sub.status).toBe(201);
  expect(sub.body.host).toBe('calendar.google.com');
  expect(JSON.stringify(sub.body)).not.toContain('secret');
  const id = sub.body.calendar_id;
  expect((await request(`calendars/${id}`)).body.name).toBe('Business');

  // Events are within the server's window relative to now; use a wide query.
  const list = await request('subscriptions');
  expect(list.body).toHaveLength(1);
  expect(
    (
      await request('subscriptions', 'POST', {
        url: 'https://calendar.google.com/calendar/ical/secret/basic.ics',
      })
    ).status
  ).toBe(409);

  feedText = 'garbage';
  const refreshed = await request(`subscriptions/${id}/refresh`, 'POST', {});
  expect(refreshed.body.last_error).toBe('Not a calendar file');

  expect((await request(`subscriptions/${id}`, 'DELETE')).status).toBe(200);
  expect((await request(`calendars/${id}`)).status).toBe(404);
  expect((await request('subscriptions')).body).toEqual([]);
});

test('events feed booking busy times and respect key scopes', async () => {
  const soon = new Date(Date.now() + 3 * 86_400_000);
  const day = soon.toISOString().slice(0, 10).replace(/-/g, '');
  feedText = `BEGIN:VCALENDAR
BEGIN:VEVENT
UID:e1
DTSTART:${day}T100000Z
DTEND:${day}T120000Z
SUMMARY:Client visit
END:VEVENT
END:VCALENDAR`;
  const sub = await request('subscriptions', 'POST', {
    url: 'https://cal.test/b.ics',
    name: 'Biz',
  });
  const events = await request('events');
  expect(events.body.map((e: any) => [e.title, e.calendar_id])).toEqual([
    ['Client visit', sub.body.calendar_id],
  ]);

  const add = await request('keys', 'POST', { name: 'add', scope: 'add' });
  expect((await request('events', 'GET', undefined, add.body.key)).status).toBe(
    403
  );
  const read = await request('keys', 'POST', { name: 'r', scope: 'read' });
  expect(
    (await request('events', 'GET', undefined, read.body.key)).body
  ).toHaveLength(1);
  expect(
    (
      await request(
        'subscriptions',
        'POST',
        { url: 'https://a.test/x.ics' },
        read.body.key
      )
    ).status
  ).toBe(403);

  await request('booking', 'POST', {
    slug: 'meet-me',
    title: 'Chat',
    duration_min: 60,
    buffer_min: 0,
    notice_min: 0,
    horizon_days: 30,
    days: [0, 1, 2, 3, 4, 5, 6],
    start: '09:00',
    end: '14:00',
    tz: 'UTC',
    calendar_id: 'daily',
    enabled: true,
  });
  const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
  const slots = await app.fetch(
    new Request(`http://localhost/v1/public/booking/meet-me?from=${iso}`)
  );
  const s = (await slots.json()).slots as string[];
  expect(
    s.filter((x) => x.startsWith(iso)).map((x) => x.slice(11, 16))
  ).toEqual(['09:00', '12:00', '13:00']);
});

test('the REST API accepts datetimes with offsets', async () => {
  const t = await request('todos', 'POST', {
    name: 'Call',
    datetime: '2026-11-10T09:00:00+03:00',
  });
  expect(t.status).toBe(201);
  expect(t.body.datetime).toBe('2026-11-10T06:00:00.000Z');
});
