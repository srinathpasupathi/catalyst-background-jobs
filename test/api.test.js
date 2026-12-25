'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, KEYS, TEXTS } = require('./setup');

let app, realError, logged;
before(async () => { app = await setup(); realError = console.error; });
after(() => { console.error = realError; app.stop(); });
beforeEach(() => { app.reset(); logged = []; console.error = (...args) => logged.push(args.join(' ')); });

test('a new task answers 202 with a random ID and starts one job that carries only the ID', async () => {
  const { status, body } = await app.start();
  assert.equal(status, 202);
  assert.match(body.task_id, /^[0-9a-f]{32}$/);
  assert.deepEqual([body.state, body.steps_done, body.steps_total], ['queued', 0, 3]);
  assert.equal(app.fake.jobs.length, 1);
  assert.deepEqual(app.fake.jobs[0].params, { task_id: body.task_id });
  assert.equal(app.fake.jobs[0].target_name, 'task_worker');
  assert.equal(app.fake.jobs[0].jobpool_name, 'background_tasks');
  const other = await app.start();
  assert.notEqual(other.body.task_id, body.task_id);
});

test('20 requests at once with one idempotency key give one task and one job', async () => {
  for (let round = 0; round < 3; round++) {
    app.reset();
    const answers = await Promise.all(Array.from({ length: 20 }, () => app.start({ idem: 'order-1' })));
    assert.equal(new Set(answers.map((a) => a.body.task_id)).size, 1);
    assert.equal(answers.filter((a) => a.status === 202).length, 1);
    assert.equal(answers.filter((a) => a.status === 200).length, 19);
    assert.equal(app.fake.tables.BackgroundTasks.length, 1);
    assert.equal(app.fake.jobs.length, 1);
  }
});

test('one idempotency key: other input is refused, another caller or other case is another task', async () => {
  const first = await app.start({ idem: 'Order-1' });
  assert.equal((await app.start({ idem: 'Order-1', body: { texts: ['other'] } })).status, 422);
  const ids = [first, await app.start({ idem: 'Order-1', key: KEYS.blog }), await app.start({ idem: 'order-1' })].map((a) => a.body.task_id);
  assert.equal(new Set(ids).size, 3);
});

test('a lost answer to the insert does not lose the task or make two', async () => {
  let dropped = 0;
  app.fake.after = (call) => (call.path === '/table/BackgroundTasks/row' && !dropped++ ? 'drop' : null);
  const { status } = await app.start({ idem: 'k' });
  assert.equal(status, 202);
  assert.equal(app.fake.tables.BackgroundTasks.length, 1);
  assert.equal(app.fake.jobs.length, 1);
});

test('a task whose job could not be submitted still gets its ID, and is stored as open', async () => {
  app.fake.before = (call) => (call.path === '/job_scheduling/job' ? 'busy' : null);
  const { status, body } = await app.start();
  assert.equal(status, 202);
  assert.equal(app.fake.jobs.length, 0);
  assert.equal(app.fake.tables.BackgroundTasks[0].state, 'open');
  assert.equal((await app.call('GET', `/tasks/${body.task_id}`)).body.state, 'queued');
  assert.ok(logged.some((line) => line.includes('Could not submit')));
});

test('without a right key nothing is read or written', async () => {
  for (const key of [null, 'wrong', KEYS.shop.toUpperCase()]) {
    assert.equal((await app.start({ key })).status, 401);
    assert.equal((await app.call('GET', `/tasks/${'a'.repeat(32)}`, { key })).status, 401);
  }
  assert.equal(app.fake.calls.length, 0);
});

test('a task of another caller looks like one that does not exist', async () => {
  const { body } = await app.start();
  for (const [method, path] of [['GET', ''], ['GET', '/result'], ['POST', '/cancel']]) {
    const theirs = await app.call(method, `/tasks/${body.task_id}${path}`, { key: KEYS.blog });
    const missing = await app.call(method, `/tasks/${'0'.repeat(32)}${path}`, { key: KEYS.blog });
    assert.equal(theirs.status, 404);
    assert.deepEqual(theirs.body, missing.body);
  }
  assert.equal(app.marks('cancel').length, 0);
  assert.equal((await app.call('GET', `/tasks/${body.task_id.toUpperCase()}`)).status, 404);
});

test('bad input is refused before anything is stored', async () => {
  const cases = [['{', 400], ['null', 400], [{ texts: [] }, 400], [{ texts: [1] }, 400], [{ texts: Array(51).fill('a') }, 400],
    [{ texts: ['x'.repeat(10001)] }, 413], ['x'.repeat(70000), 413]];
  for (const [body, status] of cases) assert.equal((await app.call('POST', '/tasks', { body })).status, status);
  assert.equal((await app.start({ idem: 'has space' })).status, 400);
  assert.equal(app.fake.tables.BackgroundTasks.length, 0);
});

test('wrong paths and methods', async () => {
  assert.equal((await app.call('GET', '/nothing')).status, 404);
  const wrong = await app.call('GET', '/tasks');
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'POST');
  assert.equal((await app.call('GET', "/tasks/' OR 1=1")).status, 404);
});

test('cancel before the job runs ends the task at once, twice is fine', async () => {
  const { body } = await app.start();
  const first = await app.call('POST', `/tasks/${body.task_id}/cancel`);
  assert.deepEqual([first.status, first.body.state], [200, 'cancelled']);
  assert.equal((await app.call('POST', `/tasks/${body.task_id}/cancel`)).body.state, 'cancelled');
  assert.equal((await app.call('GET', `/tasks/${body.task_id}/result`)).status, 410);
  assert.equal(app.fake.tables.BackgroundTasks[0].state, 'closed');
});

test('the result is not there before the end', async () => {
  const { body } = await app.start();
  const { status, headers } = await app.call('GET', `/tasks/${body.task_id}/result`);
  assert.equal(status, 409);
  assert.equal(headers.get('retry-after'), '2');
});

test('Catalyst being busy: a short time is waited out, a long time gives 503 and not 500', async () => {
  const { body } = await app.start();
  let n = 0;
  app.fake.before = (call) => (call.path === '/query' && n++ < 2 ? 'busy' : null);
  assert.equal((await app.call('GET', `/tasks/${body.task_id}`)).status, 200);
  app.fake.before = () => 'busy';
  const { status, headers } = await app.call('GET', `/tasks/${body.task_id}`);
  assert.equal(status, 503);
  assert.ok(headers.get('retry-after'));
});

test('a job that is refused because Catalyst is busy is submitted again at once', async () => {
  let busy = 2;
  app.fake.before = (call) => (call.path === '/job_scheduling/job' && busy-- > 0 ? 'busy' : null);
  assert.equal((await app.start()).status, 202);
  assert.equal(app.fake.jobs.length, 1);
});

test('a missing table is a 500, not "no such task"', async () => {
  const { TaskMarks } = app.fake.tables;
  const { body } = await app.start();
  delete app.fake.tables.TaskMarks;
  try { assert.equal((await app.call('GET', `/tasks/${body.task_id}`)).status, 500); } finally { app.fake.tables.TaskMarks = TaskMarks; }
});

test('a broken CALLER_KEYS closes the API', async () => {
  const right = process.env.CALLER_KEYS;
  try {
    for (const value of ['', 'shop', 'demo:replace-with-the-hash-from-npm-run-new-key']) {
      process.env.CALLER_KEYS = value;
      assert.equal((await app.start()).status, 500);
    }
  } finally { process.env.CALLER_KEYS = right; }
  assert.equal(app.fake.calls.length, 0);
});

test('logs hold no key, no token and no input', async () => {
  app.fake.before = () => 'drop';
  await app.start({ body: { texts: ['very private text'] } });
  const all = logged.join('\n');
  assert.ok(all);
  for (const secret of [KEYS.shop, 'fake-admin-token', 'very private']) assert.ok(!all.includes(secret));
});

test('the page is served without a key and carries no key', async () => {
  const { status, headers, body } = await app.call('GET', '/', { key: null });
  assert.equal(status, 200);
  assert.match(headers.get('content-security-policy'), /default-src 'none'/);
  assert.ok(!/localStorage|sessionStorage|innerHTML/.test(body));
  assert.ok(TEXTS && body.includes('role="status"'));
});
