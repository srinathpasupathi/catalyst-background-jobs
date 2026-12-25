'use strict';

// The rules for a task. Nothing here knows Catalyst, and nothing here knows what the work is.
//
// A task has one row in BackgroundTasks, and that row is never used to decide anything. What happened to the task is
// written as marks, and each mark can exist only once:
//   submit 1, 2, ...  a job was handed to Catalyst
//   run 1, 2, ...     a job started to work. Its beat_at shows that it is alive
//   step 0, 1, ...    the step is finished, with its result
//   cancel 0          the caller wants it to stop
//   end 0             done, failed or cancelled, with the final result
const { randomUUID } = require('crypto');

const MINUTE = 60 * 1000;
const STEP_LIMIT_MS = 1 * MINUTE;
const STEP_TRIES = 3;
// A run that has shown no sign of life for this long counts as dead. Must be longer than one try of a step.
const LEASE_MS = 3 * MINUTE;
// After this, a run starts no new step. It hands over to a new job.
const RUN_LIMIT_MS = 6 * MINUTE;
// Ends a job that hangs. By default, Catalyst itself stops a job function only after 15 minutes.
const HARD_LIMIT_MS = 10 * MINUTE;
// So many jobs in a row without one finished step, and the task ends as failed.
const MAX_SUBMITS = 5;
const MAX_TEXT = 10000; // the most characters that a Text column takes

const newest = (marks, kind) => marks.filter((m) => m.kind === kind).reduce((a, b) => (a && a.n > b.n ? a : b), null);

function look(marks, now) {
  const run = newest(marks, 'run');
  const steps = marks.filter((m) => m.kind === 'step');
  return {
    end: newest(marks, 'end'),
    cancel: newest(marks, 'cancel'),
    run,
    alive: Boolean(run) && !run.ended && now - run.beatAt < LEASE_MS,
    steps,
    lastSubmit: newest(marks, 'submit'),
    submitsSinceProgress: marks.filter((m) => m.kind === 'submit' && steps.every((s) => s.markedAt <= m.markedAt)).length
  };
}

// What the caller sees. Needs the marks with their data.
function describe(task, marks, now) {
  const { end, cancel, run, alive, steps } = look(marks, now);
  let state = 'queued';
  if (end) ({ state } = end.data);
  else if (cancel) state = 'cancelling';
  else if (alive) state = 'running';
  else if (run) state = 'waiting'; // a run stopped, and the next one has not started yet
  return {
    task_id: task.id,
    state,
    steps_done: steps.length,
    steps_total: task.stepsTotal,
    created_at: new Date(task.createdAt).toISOString(),
    finished_at: end ? new Date(end.markedAt).toISOString() : null,
    ...(end && end.data.error ? { error: end.data.error } : {})
  };
}

// The first end wins. A cancel that comes after the last step changes nothing, and the other way round.
async function finish(task, data, { store, now }) {
  await store.addMark(task.id, 'end', 0, { token: randomUUID(), now: now(), data });
  await store.closeTask(task, now());
}

async function submit(task, n, { store, now, log }) {
  // One caller only gets this number, so a task polled by many still gets one job at a time.
  if (!await store.addMark(task.id, 'submit', n, { token: randomUUID(), now: now() })) return;
  try {
    await store.submitJob(task.id);
  } catch (err) {
    // The mark stays. When no run shows up in time, nudge() submits again.
    log('Could not submit the job', task.id, err && err.code, err && err.message);
  }
}

// Looks after a task that is not finished: starts it, starts it again, or ends it. Safe to call at any time.
async function nudge(task, marks, deps) {
  const { store, now } = deps;
  const { end, cancel, alive, lastSubmit, submitsSinceProgress } = look(marks, now());
  if (end) return task.open ? void await store.closeTask(task, now()) : undefined;
  if (alive) return undefined;
  if (cancel) return finish(task, { state: 'cancelled' }, deps);
  if (!lastSubmit) return submit(task, 1, deps);
  // Wait longer each time, because the job may only be waiting for room in the job pool.
  if (now() - lastSubmit.markedAt < LEASE_MS * Math.max(submitsSinceProgress, 1)) return undefined;
  if (submitsSinceProgress >= MAX_SUBMITS) return finish(task, { state: 'failed', error: 'no_progress' }, deps);
  return submit(task, lastSubmit.n + 1, deps);
}

async function tryStep(task, i, mark, { work, store, now, log, stepLimitMs = STEP_LIMIT_MS }) {
  for (let n = 1; n <= STEP_TRIES; n++) {
    await store.beat(mark, now());
    const signal = AbortSignal.timeout(stepLimitMs);
    try {
      // The race ends the wait even if the work ignores the signal.
      const data = await Promise.race([
        work.doStep(task.input, i, signal),
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      ]);
      if (data === undefined) throw new Error('The step returned nothing');
      return { data };
    } catch (err) {
      log('A step failed', task.id, i, `try ${n}`, err && err.name, err && err.message);
    }
  }
  return { error: 'step_failed' };
}

// One job. Returns a word for the log.
async function run(id, deps) {
  const { store, now, work, state = {} } = deps;
  const startedAt = now();
  const token = randomUUID();
  const task = await store.getTask(id);
  if (!task) return 'missing';

  const before = look(await store.getMarks(id), now());
  if (before.end) { await store.closeTask(task, now()); return 'already finished'; }
  if (before.alive) return 'already running';
  // Two jobs can both get here. Only one can add this mark.
  if (!await store.addMark(id, 'run', before.run ? before.run.n + 1 : 1, { token, now: now() })) return 'already running';

  for (;;) {
    // Look again before every step: the task may be cancelled or finished, or another run may have taken over.
    const seen = look(await store.getMarks(id), now());
    if (seen.end) { await store.closeTask(task, now()); return 'already finished'; }
    if (!seen.run || seen.run.token !== token) return 'replaced';
    if (seen.cancel) { await finish(task, { state: 'cancelled' }, deps); return 'cancelled'; }

    const done = new Set(seen.steps.map((s) => s.n));
    let next = 0;
    while (done.has(next)) next++;
    if (next >= task.stepsTotal) {
      const steps = (await store.getMarks(id, { withData: true })).filter((m) => m.kind === 'step').sort((a, b) => a.n - b.n);
      const data = { state: 'done', result: work.combine(steps.map((s) => s.data)) };
      const fits = JSON.stringify(data).length <= MAX_TEXT;
      await finish(task, fits ? data : { state: 'failed', error: 'result_too_long' }, deps);
      return fits ? 'done' : 'failed';
    }

    if (state.stopped) return 'stopped';
    if (now() - startedAt >= RUN_LIMIT_MS) {
      await store.endRun(seen.run, now());
      await submit(task, seen.lastSubmit ? seen.lastSubmit.n + 1 : 1, deps);
      return 'handed over';
    }

    let { data, error } = await tryStep(task, next, seen.run, deps);
    if (!error && JSON.stringify(data).length > MAX_TEXT) error = 'step_result_too_long';
    if (error) {
      const again = look(await store.getMarks(id), now());
      if (!again.run || again.run.token !== token) return 'replaced';
      await finish(task, { state: 'failed', error }, deps);
      return 'failed';
    }
    // If a slow older run saved this step first, its result stays.
    await store.addMark(id, 'step', next, { token, now: now(), data });
  }
}

// The SDK calls have no time limit of their own, so a job could hang until Catalyst stops it.
function runInTime(id, deps, limitMs = HARD_LIMIT_MS) {
  const state = {};
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(() => { state.stopped = true; resolve('stopped'); }, limitMs);
  });
  return Promise.race([run(id, { ...deps, state }), limit]).finally(() => clearTimeout(timer));
}

// Goes through all open tasks. Finds the ones whose job was never submitted, got lost or died.
async function sweep(deps) {
  const { store, now, log } = deps;
  const startedAt = now();
  let seen = 0;
  let after;
  for (;;) {
    const tasks = await store.listOpenTasks(after);
    for (const task of tasks) {
      if (now() - startedAt >= RUN_LIMIT_MS) return { seen, all: false };
      try {
        await nudge(task, await store.getMarks(task.id), deps);
      } catch (err) {
        log('Could not look after a task', task.id, err && err.code, err && err.message);
      }
      seen++;
      after = task.rowId;
    }
    if (tasks.length < 300) return { seen, all: true };
  }
}

module.exports = {
  describe, nudge, run, runInTime, sweep, MAX_TEXT, LEASE_MS, RUN_LIMIT_MS, HARD_LIMIT_MS, STEP_LIMIT_MS, STEP_TRIES, MAX_SUBMITS
};
