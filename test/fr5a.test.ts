/** What fr5a (and any other agent) uses to manage goals, the focus timer and changes. */
import { test, expect, beforeEach, afterEach } from 'bun:test';
import { createApp } from '../src/app';
import { weekStart } from '../src/mcp';

let app: ReturnType<typeof createApp>;
let alice: string, bob: string, key: string, readKey: string;
const request = async (
  path: string,
  method = 'GET',
  body?: unknown,
  auth = alice,
) => {
  const r = await app.fetch(
    new Request(`http://localhost/v1/${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  return { status: r.status, body: (await r.json()) as any };
};
const rpc = async (auth: string, method: string, params?: unknown) => {
  const r = await app.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
  return ((await r.json()) as any).result;
};
const call = async (name: string, args = {}, auth = key) => {
  const res = await rpc(auth, 'tools/call', { name, arguments: args });
  if (res.isError) throw new Error(res.content[0].text);
  return JSON.parse(res.content[0].text);
};
const register = async (username: string) =>
  (
    await request(
      'auth/register',
      'POST',
      { username, password: 'long-test-password' },
      '',
    )
  ).body.token;
const task = async (name: string, extra = {}) =>
  (await request('todos', 'POST', { name, ...extra })).body.id as string;
const status = async (id: string) => (await request(`todos/${id}`)).body.status;

beforeEach(async () => {
  app = createApp(':memory:', { allowRegistration: true });
  alice = await register('alice');
  bob = await register('bob');
  const make = async (name: string, scope: string) =>
    (await request('keys', 'POST', { name, scope })).body.key;
  key = await make('fr5a', 'write');
  readKey = await make('reader', 'read');
});
afterEach(() => app.db.close());

test('tools say which ones only read', async () => {
  const { tools } = await rpc(key, 'tools/list');
  const of = (n: string) => tools.find((t: any) => t.name === n).annotations;
  expect(of('list_goals').readOnlyHint).toBe(true);
  expect(of('get_focus').readOnlyHint).toBe(true);
  expect(of('list_changes').readOnlyHint).toBe(true);
  expect(of('start_focus').readOnlyHint).toBe(false);
  expect(of('undo_change').readOnlyHint).toBe(false);
  expect(of('delete_goal').destructiveHint).toBe(true);
});

test('goals: add, progress, change, delete', async () => {
  await request('goal_categories', 'POST', { name: 'Health' });
  const goal = await call('add_goal', {
    name: 'Run 10k',
    importance: 8,
    weekly_target: 3,
    category: 'health',
  });
  const t = await task('Run', { goal_id: goal.id });
  await task('Stretch', { goal_id: goal.id });
  await request(`todos/${t}`, 'PATCH', { status: 'completed' });
  expect((await call('list_goals'))[0]).toMatchObject({
    name: 'Run 10k',
    category: 'Health',
    done_this_week: 1,
    open_tasks: 1,
  });
  expect(
    await call('update_goal', { id: goal.id, weekly_target: 0, category: '' }),
  ).toMatchObject({ weekly_target: null, category_id: null, importance: 8 });
  expect(call('add_goal', { name: 'x', category: 'nope' })).rejects.toThrow(
    'Health',
  );
  await call('delete_goal', { id: goal.id });
  expect(await call('list_goals')).toEqual([]);
  expect((await request('todos')).body).toHaveLength(2);
});

test('the week starts on Monday in the user’s zone', () => {
  // Sunday 22:00 UTC is already Monday in Riyadh.
  const now = new Date('2026-12-13T22:00:00Z');
  expect(weekStart(now, 'Asia/Riyadh')).toBe('2026-12-13T21:00:00.000Z');
  expect(weekStart(now, 'UTC')).toBe('2026-12-07T00:00:00.000Z');
});

test('focus: start, adjust, switch task, stop, done', async () => {
  const a = await task('Write', { time_needed: 50 }),
    b = await task('Read');
  expect(await call('get_focus')).toEqual({ active: false });
  expect(await call('start_focus', { task_id: a })).toMatchObject({
    active: true,
    task: 'Write',
    minutes: 50,
    minutes_left: 50,
  });
  expect(await status(a)).toBe('in_progress');
  expect((await call('adjust_focus', { minutes: 5 })).minutes_left).toBe(55);
  // Starting the same task again keeps the running timer.
  expect((await call('start_focus', { task_id: a, minutes: 1 })).minutes).toBe(
    55,
  );
  expect((await call('start_focus', { task_id: b })).minutes).toBe(25);
  expect(await status(a)).toBe('pending');
  await call('stop_focus');
  expect(await status(b)).toBe('pending');
  expect(call('stop_focus')).rejects.toThrow('No focus session');
  await call('start_focus', { task_id: b });
  await call('stop_focus', { done: true });
  expect(await status(b)).toBe('completed');
  expect(call('start_focus', { task_id: b })).rejects.toThrow('already closed');
  expect((await request('focus', 'POST', { todo_id: a }, readKey)).status).toBe(
    403,
  );
  expect((await request('focus', 'POST', { todo_id: a }, bob)).status).toBe(
    404,
  );
});

test('focus ends when its task is finished or deleted elsewhere', async () => {
  const a = await task('A'),
    b = await task('B');
  await call('start_focus', { task_id: a });
  await call('complete_task', { id: a });
  expect((await request('focus')).body.session).toBeNull();
  await call('start_focus', { task_id: b });
  await call('delete_task', { id: b });
  expect((await request('focus')).body.session).toBeNull();
});

test('focus: the app pushes its timer, the later change wins', async () => {
  const session = {
    todo_id: 'made-offline',
    name: 'Offline task',
    ends_at: new Date(Date.now() + 600_000).toISOString(),
    minutes: 10,
    prev_status: 'pending',
  };
  const push = (s: unknown, changed_at: string, auth = alice) =>
    request('focus/device', 'POST', { session: s, changed_at }, auth);
  const first = await push(session, new Date().toISOString());
  expect(first.body.session.todo_id).toBe('made-offline');
  // A phone coming back online with an older change doesn't take over.
  const late = await push(null, '2026-01-01T00:00:00.000Z');
  expect(late.body).toEqual(first.body);
  // A clock that runs ahead can't lock others out.
  await push(session, new Date(Date.now() + 3_600_000).toISOString());
  await Bun.sleep(2);
  const cleared = await push(null, new Date().toISOString());
  expect(cleared.body.session).toBeNull();
  expect(cleared.body.rev).toBeGreaterThan(first.body.rev);
  expect((await push(null, new Date().toISOString(), key)).status).toBe(403);
  expect((await push({ todo_id: 'x' }, new Date().toISOString())).status).toBe(
    400,
  );
});

test('changes: who, before and after', async () => {
  const goal = await call('add_goal', { name: 'Read more' });
  await request(`goals/${goal.id}`, 'PATCH', { importance: 9 });
  const list = await call('list_changes', { entity: 'goals' });
  expect(list[0]).toMatchObject({
    action: 'updated',
    by: 'app',
    name: 'Read more',
    fields: [{ field: 'importance', before: 5, after: 9 }],
  });
  expect(list[1]).toMatchObject({ action: 'created', by: 'fr5a' });
  // Saving the same values again isn't a change.
  await request(`goals/${goal.id}`, 'PATCH', { importance: 9 });
  expect(await call('list_changes')).toHaveLength(2);
  expect((await request('changes', 'GET', undefined, bob)).body).toEqual([]);
  expect((await request('changes', 'GET', undefined, readKey)).status).toBe(
    403,
  );
});

test('undo: update, create, delete, and refusing a stale one', async () => {
  const id = await task('Original');
  const undo = async () =>
    call('undo_change', { id: (await call('list_changes'))[0].id });
  await call('update_task', { id, name: 'Renamed' });
  await undo();
  expect((await request(`todos/${id}`)).body.name).toBe('Original');

  await call('delete_task', { id });
  await undo();
  expect((await request(`todos/${id}`)).body.name).toBe('Original');

  const note = await call('add_note', { title: 'Oops' });
  await undo();
  expect((await request(`notes/${note.id}`)).status).toBe(404);

  await call('update_task', { id, name: 'One' });
  const stale = (await call('list_changes'))[0].id;
  await call('update_task', { id, name: 'Two' });
  expect(call('undo_change', { id: stale })).rejects.toThrow('changed again');
  expect(
    (await request(`changes/${stale}/undo`, 'POST', undefined, bob)).status,
  ).toBe(404);
});

test('synced edits are logged as the app; undo reaches the next sync', async () => {
  const id = await task('Sync me');
  const { cursor } = (await request('sync', 'POST', { changes: [] })).body;
  await call('update_task', { id, priority: 'urgent' });
  await call('undo_change', { id: (await call('list_changes'))[0].id });
  const { records } = (
    await request('sync', 'POST', { changes: [], since: cursor })
  ).body;
  expect(records).toHaveLength(1);
  expect(records[0].data.priority).toBe('moderate');
});

test('deleting the account removes its timer and change log', async () => {
  await call('start_focus', { task_id: await task('A') });
  expect(
    (await request('account', 'DELETE', { password: 'long-test-password' }))
      .status,
  ).toBe(200);
  for (const t of ['changes', 'focus'])
    expect(
      (app.db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as any).n,
    ).toBe(0);
});
