import { test, expect, beforeEach, afterEach } from 'bun:test';
import { createApp } from '../src/app';
import { toUtc } from '../src/mcp';

let app: ReturnType<typeof createApp>;
let alice: string;
const request = async (
  path: string,
  method = 'GET',
  body?: unknown,
  auth = alice
) => {
  const r = await app.fetch(
    new Request(`http://localhost/v1/${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );
  return { status: r.status, body: await r.json() };
};
let nextId = 1;
const rpc = async (
  key: string,
  method: string,
  params?: unknown,
  notify = false
) => {
  const r = await app.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        ...(notify ? {} : { id: nextId++ }),
        method,
        params,
      }),
    })
  );
  return { status: r.status, body: r.status === 202 ? null : await r.json() };
};
const call = async (
  key: string,
  name: string,
  args: Record<string, unknown> = {}
) => {
  const r = await rpc(key, 'tools/call', { name, arguments: args });
  const res = r.body.result;
  return {
    error: !!res.isError,
    data: res.isError ? res.content[0].text : JSON.parse(res.content[0].text),
  };
};

beforeEach(async () => {
  app = createApp(':memory:', { allowRegistration: true });
  alice = (
    await request(
      'auth/register',
      'POST',
      { username: 'alice', password: 'long-test-password' },
      ''
    )
  ).body.token;
  await request('prefs', 'PATCH', { tz: 'Asia/Riyadh' });
  await request('calendars', 'POST', { name: 'Business', color: '#336699' });
});
afterEach(() => app.db.close());

test('toUtc reads local and offset times', () => {
  expect(toUtc('2026-11-10 09:00', 'Asia/Riyadh')).toBe(
    '2026-11-10T06:00:00.000Z'
  );
  expect(toUtc('2026-11-10T9:30', 'Asia/Riyadh')).toBe(
    '2026-11-10T06:30:00.000Z'
  );
  expect(toUtc('2026-11-10', 'Asia/Riyadh')).toBe('2026-11-10T06:00:00.000Z');
  expect(toUtc('2026-11-10T09:00:00Z', 'Asia/Riyadh')).toBe(
    '2026-11-10T09:00:00.000Z'
  );
  expect(() => toUtc('next friday', 'UTC')).toThrow("Can't read the time");
});

test('auth: no key, bad key, feed key, GET', async () => {
  const none = await app.fetch(
    new Request('http://localhost/mcp', { method: 'POST', body: '{}' })
  );
  expect(none.status).toBe(401);
  expect(none.headers.get('www-authenticate')).toContain('Bearer');
  expect((await rpc('a'.repeat(64), 'initialize')).status).toBe(401);
  const feed = (await request('keys', 'POST', { name: 'f', scope: 'feed' }))
    .body.key;
  expect((await rpc(feed, 'initialize')).status).toBe(403);
  expect((await app.fetch(new Request('http://localhost/mcp'))).status).toBe(
    405
  );
});

test('handshake and tool lists depend on the key', async () => {
  const write = (
    await request('keys', 'POST', { name: 'Claude', scope: 'write' })
  ).body.key;
  const init = await rpc(write, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  });
  expect(init.body.result.serverInfo.name).toBe('2du');
  expect(init.body.result.capabilities.tools).toBeDefined();
  expect(init.body.result.instructions).toContain('Asia/Riyadh');
  expect(
    (await rpc(write, 'notifications/initialized', undefined, true)).status
  ).toBe(202);

  const names = async (key: string) =>
    (await rpc(key, 'tools/list')).body.result.tools
      .map((t: any) => t.name)
      .sort();
  expect(await names(write)).toContain('update_task');
  expect(await names(write)).not.toContain('book_slot');
  const add = (await request('keys', 'POST', { name: 'Grok', scope: 'add' }))
    .body.key;
  expect(await names(add)).toEqual([
    'add_note',
    'add_task',
    'list_calendars',
    'list_goals',
  ]);
  const read = (await request('keys', 'POST', { name: 'r', scope: 'read' }))
    .body.key;
  expect(await names(read)).not.toContain('add_task');
  const denied = await call(read, 'add_task', { name: 'x' });
  expect(denied.error).toBe(true);
  expect(denied.data).toContain("can't use add_task");
  expect((await rpc(write, 'nope')).body.error.code).toBe(-32601);
});

test('add, find, move, complete a task in local time', async () => {
  const key = (
    await request('keys', 'POST', { name: 'Claude', scope: 'write' })
  ).body.key;
  const added = await call(key, 'add_task', {
    name: 'Send invoice',
    when: '2026-11-10 09:00',
    minutes: 30,
    calendar: 'business',
  });
  expect(added.error).toBe(false);
  expect(added.data).toMatchObject({
    name: 'Send invoice',
    when: '2026-11-10 09:00',
    calendar: 'Business',
    minutes: 30,
  });
  const raw = (await request(`todos/${added.data.id}`)).body;
  expect(raw.datetime).toBe('2026-11-10T06:00:00.000Z');

  const day = await call(key, 'get_agenda', { date: '2026-11-10' });
  expect(day.data.items.map((i: any) => i.name)).toEqual(['Send invoice']);
  expect(
    (await call(key, 'get_agenda', { date: '2026-11-11' })).data.items
  ).toEqual([]);

  const moved = await call(key, 'update_task', {
    id: added.data.id,
    when: '2026-11-11 14:30',
  });
  expect(moved.data.when).toBe('2026-11-11 14:30');
  expect(
    (await call(key, 'complete_task', { id: added.data.id })).data.status
  ).toBe('completed');
  expect(
    (await call(key, 'list_tasks', { query: 'invoice' })).data
  ).toHaveLength(1);

  const wrong = await call(key, 'add_task', { name: 'x', calendar: 'nope' });
  expect(wrong.error).toBe(true);
  expect(wrong.data).toContain('Business');

  const cals = await call(key, 'list_calendars');
  expect(cals.data).toEqual([
    expect.objectContaining({ name: 'Business', outside: false }),
  ]);
  expect(
    (await call(key, 'add_note', { title: 'Idea', content: 'Bundle pricing' }))
      .data.title
  ).toBe('Idea');
  expect(
    (await call(key, 'list_notes', { query: 'bundle' })).data[0].title
  ).toBe('Idea');
});

test('an add-only key can add but nothing else', async () => {
  const key = (await request('keys', 'POST', { name: 'Grok', scope: 'add' }))
    .body.key;
  const added = await call(key, 'add_task', {
    name: 'Call supplier',
    when: '2026-11-10 10:00',
    calendar: 'Business',
  });
  expect(added.error).toBe(false);
  expect(added.data.calendar).toBe('Business');
});
