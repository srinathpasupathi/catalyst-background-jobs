'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const { setup, TEXTS } = require('./setup');
const { openStore } = require('../functions/task_worker/shared/store');
const work = require('../functions/task_worker/shared/work');
const tasks = require('../functions/task_worker/shared/tasks');
const job = require('../functions/task_worker');

const { run, runInTime, sweep, LEASE_MS, RUN_LIMIT_MS, HARD_LIMIT_MS, STEP_LIMIT_MS, STEP_TRIES, MAX_SUBMITS } = tasks;
let app, store, clock, ran, id, logged;

// Counts words like the real work, without its pause.
const quick = { ...work, doStep: async (input, i) => { ran.push(i); return { words: input.texts[i].split(' ').length }; } };
const deps = (extra) => ({ store, work: quick, now: () => clock, log: (...args) => logged.push(args.join(' ')), ...extra });
const get = async (what = '') => (await app.call('GET', `/tasks/${id}${what}`)).body;
const sweepNow = () => sweep(deps());

before(async () => {
  app = await setup();
  store = await openStore({ catalystHeaders: app.fake.catalystHeaders }, { jobPool: 'background_tasks' });
});
after(() => app.stop());
beforeEach(async () => {
  app.reset();
  ran = [];
  logged = [];
  clock = Date.now();
  id = (await app.start()).body.task_id;
});

test('does every step once, in order, and the result can be fetched', async () => {
  assert.equal(await run(id, deps()), 'done');
  assert.deepEqual(ran, [0, 1, 2]);
  const { state, steps_done: done, finished_at: finished } = await get();
  assert.deepEqual([state, done], ['done', 3]);
  assert.ok(finished);
  assert.deepEqual(await get('/result'), { words: 6, per_text: [2, 1, 3] });
  assert.equal(app.fake.tables.BackgroundTasks[0].state, 'closed');
  assert.equal(await run(id, deps()), 'already finished');
  assert.equal(ran.length, 3);
});

test('progress is visible while the job works', async () => {
  const seen = [];
  await run(id, deps({ work: { ...quick, doStep: async (...args) => { const t = await get(); seen.push([t.state, t.steps_done]); return quick.doStep(...args); } } }));
  assert.deepEqual(seen, [['running', 0], ['running', 1], ['running', 2]]);
});

test('20 jobs for one task at the same moment do the work once', async () => {
  for (let round = 0; round < 3; round++) {
    app.reset();
    ran = [];
    id = (await app.start()).body.task_id;
    // Hold every reader until all of them have seen the task as free.
    let readers = 0;
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    app.fake.after = async (call) => {
      if (!call.raw.includes('FROM TaskMarks WHERE task_id') || readers >= 20) return;
      if (++readers === 20) openGate();
      await gate;
    };
    const results = await Promise.all(Array.from({ length: 20 }, () => run(id, deps())));
    app.fake.after = null;
    assert.equal(readers, 20);
    assert.deepEqual(ran, [0, 1, 2]);
    assert.equal(results.filter((r) => r === 'done').length, 1);
    assert.equal(app.marks('run').length, 1);
  }
});

test('a mark goes to one caller of 20, and a lost answer does not lose it', async () => {
  const add = (token) => store.addMark(id, 'run', 1, { token, now: clock });
  const won = await Promise.all(Array.from({ length: 20 }, (_, i) => add(`run-${i}`)));
  assert.equal(won.filter(Boolean).length, 1);
  // The insert is carried out, its answer is lost, and the SDK sends it again.
  let dropped = 0;
  app.fake.after = (call) => (call.path === '/table/TaskMarks/row' && !dropped++ ? 'drop' : null);
  assert.equal(await store.addMark(id, 'run', 2, { token: 'mine', now: clock }), true);
  assert.equal(dropped, 2);
  assert.equal(app.marks('run').length, 2);
});

test('the fake does not treat a conditional UPDATE as a lock', async () => {
  const update = () => fetch(`${process.env.X_ZOHO_CATALYST_CONSOLE_URL}/baas/v1/project/1/query`, {
    method: 'POST', body: JSON.stringify({ query: "UPDATE BackgroundTasks SET state = 'closed' WHERE state = 'open'" })
  }).then((res) => res.json());
  const winners = (await Promise.all(Array.from({ length: 20 }, update))).filter((r) => r.data.length === 1);
  assert.ok(winners.length > 1);
});

// A job that dies in the middle of step 1: its promise never comes back.
async function dieInStep1() {
  const reached = new Promise((resolve) => {
    run(id, deps({ work: { ...quick, doStep: (input, i, signal) => (i === 1 ? (resolve(), new Promise(() => {})) : quick.doStep(input, i, signal)) }, stepLimitMs: 2 ** 30 }));
  });
  await reached;
}

test('a job that stopped halfway is recognised, and the next one goes on from the last finished step', async () => {
  await dieInStep1();
  assert.deepEqual(ran, [0]);
  assert.equal(app.fake.jobs.length, 1);
  await sweepNow();
  assert.equal(app.fake.jobs.length, 1, 'too early to call it dead');
  assert.equal(await run(id, deps()), 'already running');

  clock += LEASE_MS + 1000;
  await sweepNow();
  assert.equal(app.fake.jobs.length, 2);
  assert.equal(await run(id, deps()), 'done');
  assert.deepEqual(ran, [0, 1, 2]);
  assert.deepEqual(await get('/result'), { words: 6, per_text: [2, 1, 3] });
});

test('an old run that wakes up after another took over changes nothing', async () => {
  let wake;
  const asleep = new Promise((resolve) => { wake = resolve; });
  let inStep;
  const reached = new Promise((resolve) => { inStep = resolve; });
  const old = run(id, deps({ stepLimitMs: 2 ** 30, work: { ...quick, doStep: async () => { inStep(); await asleep; return { words: 999 }; } } }));
  await reached;
  clock += LEASE_MS + 1000;
  assert.equal(await run(id, deps()), 'done');
  wake();
  assert.equal(await old, 'already finished');
  assert.deepEqual(await get('/result'), { words: 6, per_text: [2, 1, 3] });
});

test('an old run whose step fails cannot fail the task of the new run', async () => {
  let fail;
  let inStep;
  const reached = new Promise((resolve) => { inStep = resolve; });
  const gate = new Promise((_, reject) => { fail = reject; });
  gate.catch(() => {});
  const old = run(id, deps({ stepLimitMs: 2 ** 30, work: { ...quick, doStep: async () => { inStep(); await gate; } } }));
  await reached;
  clock += LEASE_MS + 1000;
  let answer;
  await run(id, deps({ work: { ...quick, doStep: async (...args) => { if (!answer) { fail(new Error('late')); answer = await old; } return quick.doStep(...args); } } }));
  assert.equal(answer, 'replaced');
  assert.equal((await get()).state, 'done');
});

test('a task whose job was never submitted is found by the sweep', async () => {
  app.reset();
  app.fake.before = (call) => (call.path === '/job_scheduling/job' ? 'drop' : null);
  const realError = console.error;
  console.error = () => {};
  try { id = (await app.start()).body.task_id; } finally { console.error = realError; }
  assert.equal(app.fake.jobs.length, 0);
  app.fake.before = null;
  clock += LEASE_MS + 1000;
  assert.deepEqual(await sweepNow(), { seen: 1, all: true });
  assert.equal(app.fake.jobs.length, 1);
  await sweepNow();
  assert.equal(app.fake.jobs.length, 1, 'one job, not one for each sweep');
});

test('a task that was stored and nothing more is started when somebody asks for it', async () => {
  app.fake.tables.TaskMarks.length = app.fake.jobs.length = 0;
  await Promise.all(Array.from({ length: 10 }, () => get()));
  assert.equal(app.fake.jobs.length, 1);
});

test('a task that never makes progress ends as failed, with longer and longer waits', async () => {
  const at = [];
  const started = clock;
  for (let minute = 0; minute < 120 && app.fake.tables.BackgroundTasks[0].state === 'open'; minute++) {
    const jobs = app.fake.jobs.length;
    await sweepNow();
    if (app.fake.jobs.length > jobs) at.push(Math.round((clock - started) / 60000));
    clock += 60000;
  }
  assert.equal(app.fake.jobs.length, MAX_SUBMITS);
  assert.ok(at.every((t, i) => !i || t - at[i - 1] > (at[i - 1] - (at[i - 2] || 0))), String(at));
  const { state, error } = await get();
  assert.deepEqual([state, error], ['failed', 'no_progress']);
});

test('cancel stops the job at the next step', async () => {
  const slow = { ...quick, doStep: async (input, i) => {
    if (i === 1) assert.equal((await app.call('POST', `/tasks/${id}/cancel`)).status, 202);
    if (i === 1) assert.equal((await get()).state, 'cancelling');
    return quick.doStep(input, i);
  } };
  assert.equal(await run(id, deps({ work: slow })), 'cancelled');
  assert.deepEqual(ran, [0, 1]);
  assert.equal((await get()).state, 'cancelled');
  assert.equal((await app.call('GET', `/tasks/${id}/result`)).status, 410);
});

test('cancel after the end changes nothing', async () => {
  await run(id, deps());
  assert.equal((await app.call('POST', `/tasks/${id}/cancel`)).body.state, 'done');
  assert.equal((await app.call('GET', `/tasks/${id}/result`)).status, 200);
});

test('a step that fails twice is tried again, one that always fails ends the task', async () => {
  let failures = 0;
  const shaky = { ...quick, doStep: async (input, i) => { if (i === 1 && failures++ < 2) throw new Error('hiccup'); return quick.doStep(input, i); } };
  assert.equal(await run(id, deps({ work: shaky })), 'done');
  id = (await app.start()).body.task_id;
  assert.equal(await run(id, deps({ work: { ...quick, doStep: async () => { throw new Error('no'); } } })), 'failed');
  const { state, error } = await get();
  assert.deepEqual([state, error], ['failed', 'step_failed']);
});

test('a step that ignores its time limit is given up', async () => {
  assert.equal(await run(id, deps({ stepLimitMs: 10, work: { ...quick, doStep: () => new Promise((r) => { setTimeout(r, 5000).unref(); }) } })), 'failed');
});

test('results that do not fit into a column fail the task and are not stored cut off', async () => {
  assert.equal(await run(id, deps({ work: { ...quick, doStep: async () => 'x'.repeat(10001) } })), 'failed');
  assert.equal((await get()).error, 'step_result_too_long');
  id = (await app.start()).body.task_id;
  assert.equal(await run(id, deps({ work: { ...quick, combine: () => 'x'.repeat(10001) } })), 'failed');
  assert.equal((await get()).error, 'result_too_long');
});

test('a long task is handed over to a new job before the time limit', async () => {
  const slow = { ...quick, doStep: async (input, i) => { clock += RUN_LIMIT_MS; return quick.doStep(input, i); } };
  assert.equal(await run(id, deps({ work: slow })), 'handed over');
  assert.deepEqual(ran, [0]);
  assert.equal(app.fake.jobs.length, 2);
  assert.equal((await get()).state, 'waiting');
  assert.equal(await run(id, deps()), 'done');
  assert.deepEqual(ran, [0, 1, 2]);
});

test('a call to Catalyst that hangs ends the job, and the job starts no new step', async () => {
  app.fake.before = (call) => (call.raw.includes('beat_at') && call.method === 'PATCH' ? sleep(300) : null);
  assert.equal(await runInTime(id, deps(), 100), 'stopped');
  await sleep(700);
  assert.ok(ran.length <= 1);
});

test('the time limits fit together', () => {
  assert.ok(STEP_LIMIT_MS * 2 < LEASE_MS);
  assert.ok(RUN_LIMIT_MS + STEP_LIMIT_MS * STEP_TRIES < HARD_LIMIT_MS);
  assert.ok(HARD_LIMIT_MS <= 10 * 60 * 1000);
});

test('more than 300 marks and more than 300 open tasks are all read', async () => {
  const { TaskMarks: marks, BackgroundTasks: rows } = app.fake.tables;
  for (let n = 100; n < 450; n++) marks.push({ ...marks[0], ROWID: String(18000000000000 + n), mark_key: `m${n}`, n: String(n) });
  assert.equal((await store.getMarks(id)).length, 351);
  for (let n = 0; n < 350; n++) rows.push({ ...rows[0], ROWID: String(18000000000000 + n), task_id: n.toString(16).padStart(32, '0'), idem_key: `i${n}` });
  assert.equal((await sweepNow()).seen, 351);
});

test('a mark that arrives between two pages does not make another one count twice', async () => {
  const { TaskMarks: marks } = app.fake.tables;
  for (let n = 100; n < 450; n++) marks.push({ ...marks[0], ROWID: String(18000000000000 + n), mark_key: `m${n}`, n: String(n) });
  let late = { ...marks[0], ROWID: '5', mark_key: 'late', kind: 'cancel' }; // a new row can get a low ROWID
  app.fake.after = (call) => { if (late && call.raw.includes('FROM TaskMarks')) { marks.push(late); late = null; } };
  const read = (await store.getMarks(id)).map((m) => m.rowId);
  assert.equal(late, null);
  assert.equal(new Set(read).size, read.length);
  assert.equal(read.length, 351);
});

test('the job function: a task, a sweep, and an outage', async () => {
  const call = async (params) => {
    let ended;
    await job({ getJobParam: (name) => params[name] }, { catalystHeaders: app.fake.catalystHeaders, closeWithSuccess: () => { ended = 'success'; }, closeWithFailure: () => { ended = 'failure'; } });
    return ended;
  };
  const real = [console.log, console.error];
  console.log = console.error = (...args) => logged.push(args.join(' '));
  try {
    assert.equal(await call({ action: 'sweep' }), 'success');
    app.fake.before = () => 'drop';
    assert.equal(await call({ task_id: id }), 'failure');
  } finally { [console.log, console.error] = real; }
  assert.ok(!logged.join('\n').includes('fake-admin-token'));
});

test('the example work counts words', async () => {
  assert.deepEqual(await work.doStep({ texts: ["Grüße, it's 3 o'clock"] }, 0, AbortSignal.timeout(5000)), { words: 6 });
  assert.equal(work.plan({ texts: TEXTS }).steps, 3);
});

test('both functions carry the same copy of shared/', () => {
  const root = path.join(__dirname, '..');
  for (const name of fs.readdirSync(path.join(root, 'shared'))) {
    const text = fs.readFileSync(path.join(root, 'shared', name), 'utf8');
    for (const fn of ['task_api', 'task_worker']) {
      assert.equal(fs.readFileSync(path.join(root, 'functions', fn, 'shared', name), 'utf8'), text, `Run npm run sync (${fn}/${name})`);
    }
  }
});

test('every service class gets the app', () => {
  const text = fs.readFileSync(path.join(__dirname, '../shared/store.js'), 'utf8');
  assert.ok(!/new (Datastore|JobScheduling)\(\s*\)/.test(text));
  assert.match(text, /scope: 'admin'/);
});
