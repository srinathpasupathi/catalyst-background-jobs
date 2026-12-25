'use strict';

// The only file that talks to Catalyst.
const { setTimeout: sleep } = require('timers/promises');
const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');
const { JobScheduling } = require('@zcatalyst/job-scheduling');

const TASKS = 'BackgroundTasks';
const MARKS = 'TaskMarks';
const PAGE = 300; // by default, the most rows that one SELECT returns

// Everything that goes into a query passes one of these.
const checked = (pattern, what) => (value) => {
  if (!pattern.test(String(value))) throw new Error(`Unexpected ${what}`);
  return String(value);
};
const taskId = checked(/^[0-9a-f]{32}$/, 'task ID');
const idemKey = checked(/^[0-9a-f]{64}$/, 'idempotency key');
const rowId = checked(/^\d{1,19}$/, 'ROWID');

const isBusy = (err) => Boolean(err) && (Number(err.statusCode) === 429 || /TOO_MANY_REQUESTS/.test(String(err.code)));

// By default, Catalyst answers 429 when too many calls run at once. Such a call was not carried out, so it is safe to repeat.
async function patiently(call, tries = 4) {
  for (let n = 1; ; n++) {
    try { return await call(); } catch (err) {
      if (!isBusy(err) || n === tries) throw err;
      await sleep(100 * 2 ** n * (0.5 + Math.random()));
    }
  }
}

const toTask = (row) => ({
  rowId: row.ROWID,
  id: row.task_id,
  owner: row.owner_name,
  inputHash: row.input_hash,
  input: JSON.parse(row.input_text),
  stepsTotal: Number(row.steps_total), // numbers come back as strings
  open: row.state === 'open',
  createdAt: Number(row.created_at)
});
const TASK_COLUMNS = 'ROWID, task_id, owner_name, input_hash, input_text, steps_total, state, created_at';

const toMark = (row) => ({
  rowId: row.ROWID,
  kind: row.kind,
  n: Number(row.n),
  token: row.token,
  markedAt: Number(row.marked_at),
  beatAt: Number(row.beat_at),
  ended: Number(row.ended_at) > 0,
  data: row.data_text ? JSON.parse(row.data_text) : null
});

// source is the request of an Advanced I/O function, or the context of a job function.
async function openStore(source, { jobPool }) {
  if (!/^\w{1,100}$/.test(jobPool || '')) throw new Error('JOB_POOL is not set');
  // Admin scope, because callers have a key of this API and are not signed-in Catalyst users. The key was checked before.
  // Always pass the app to the service class, so calls run with the scope you chose.
  const app = await zcAuth.init(source, { scope: 'admin' });
  const db = new Datastore(app);
  const jobs = new JobScheduling(app);
  const select = async (table, sql) => (await patiently(() => db.executeZCQLQuery(sql))).map((row) => row[table]);
  const findTask = async (where) => {
    const [row] = await select(TASKS, `SELECT ${TASK_COLUMNS} FROM ${TASKS} WHERE ${where}`);
    return row && toTask(row);
  };

  return {
    // Returns the task that has this idempotency key: the new one, or the one that was there before.
    async insertTask({ id, owner, idemKey: key, inputHash, inputText, stepsTotal, now }) {
      const row = {
        task_id: id, owner_name: owner, idem_key: key, input_hash: inputHash, input_text: inputText,
        steps_total: stepsTotal, state: 'open', created_at: now, finished_at: 0
      };
      try {
        const { ROWID } = await patiently(() => db.table(TASKS).insertRow(row));
        return toTask({ ...row, ROWID });
      } catch (err) {
        // Taken, or a real failure? Look at the row to find out. It can also be our own: the SDK can send a write
        // again after a lost connection. The caller compares the ID.
        const found = await findTask(`idem_key = '${idemKey(key)}'`);
        if (!found) throw err;
        return found;
      }
    },

    getTask: (id) => findTask(`task_id = '${taskId(id)}'`),

    // Only a copy for the sweep. The "end" mark is what counts, so writing this twice does no harm.
    closeTask: (task, now) => patiently(() => db.table(TASKS).updateRow({ ROWID: task.rowId, state: 'closed', finished_at: now })),

    async listOpenTasks(after = '0') {
      return (await select(TASKS, `SELECT ${TASK_COLUMNS} FROM ${TASKS} WHERE state = 'open' AND ROWID > ${rowId(after)} ` +
        `ORDER BY ROWID ASC LIMIT 1, ${PAGE}`)).map(toTask);
    },

    async getMarks(id, { withData = false } = {}) {
      const columns = `ROWID, kind, n, token, marked_at, beat_at, ended_at${withData ? ', data_text' : ''}`;
      const marks = [];
      for (;;) {
        // Goes on after the last ROWID instead of counting rows: new rows do not always get the highest ROWID, so with an
        // offset a row that arrives between two pages would move an old one onto the next page, and it would count twice.
        const after = marks.length ? marks.at(-1).rowId : '0';
        const page = await select(MARKS, `SELECT ${columns} FROM ${MARKS} WHERE task_id = '${taskId(id)}' ` +
          `AND ROWID > ${rowId(after)} ORDER BY ROWID ASC LIMIT 1, ${PAGE}`); // LIMIT counts from 1
        marks.push(...page.map(toMark));
        if (page.length < PAGE) return marks;
      }
    },

    // True for one caller only, however many try at once: mark_key is unique.
    // A conditional UPDATE is not a lock; use an insert into a unique column.
    async addMark(id, kind, n, { token, now, data = null }) {
      const key = `${taskId(id)}-${kind}-${n}`;
      try {
        await patiently(() => db.table(MARKS).insertRow({
          mark_key: key, task_id: id, kind, n, token, marked_at: now, beat_at: now, ended_at: 0,
          data_text: data === null ? '' : JSON.stringify(data)
        }));
        return true;
      } catch (err) {
        const [row] = await select(MARKS, `SELECT token FROM ${MARKS} WHERE mark_key = '${key}'`);
        if (!row) throw err;
        // Our own row: the insert went through, its answer got lost, and the SDK sent it again.
        return row.token === token;
      }
    },

    // Only the run that owns the mark calls these two.
    beat: (mark, now) => patiently(() => db.table(MARKS).updateRow({ ROWID: mark.rowId, beat_at: now })),
    endRun: (mark, now) => patiently(() => db.table(MARKS).updateRow({ ROWID: mark.rowId, ended_at: now })),

    // Only the ID goes into the job. Everything else stays in the table.
    submitJob: (id) => patiently(() => jobs.JOB.submitJob({
      job_name: `task_${taskId(id).slice(0, 12)}`,
      jobpool_name: jobPool,
      target_type: 'Function',
      target_name: 'task_worker',
      params: { task_id: id }
    }))
  };
}

module.exports = { openStore, isBusy };
