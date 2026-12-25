'use strict';

const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('crypto');
const { describe, nudge, MAX_TEXT } = require('./shared/tasks');

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const answer = (status, body, headers) => ({ status, body, headers });

// CALLER_KEYS is a list like "shop:HASH,blog:HASH". Returns the name that belongs to the key.
function whoCalls(key, setting) {
  const callers = String(setting || '').split(',').map((part) => part.trim().split(':'));
  if (!callers.every(([name, hash]) => /^[a-z0-9_]{1,30}$/.test(name) && /^[0-9a-f]{64}$/.test(hash || ''))) {
    throw new Error('CALLER_KEYS is not set correctly');
  }
  if (typeof key !== 'string' || !key) return null;
  const given = Buffer.from(sha256(key), 'hex');
  const found = callers.find(([, hash]) => timingSafeEqual(Buffer.from(hash, 'hex'), given));
  return found ? found[0] : null;
}

async function create({ owner, headers, body, work, openStore, now, log }) {
  let json;
  try { json = JSON.parse(body); } catch { return answer(400, { error: 'not_json' }); }
  const { problem, input, steps } = work.plan(json);
  if (problem) return answer(400, { error: 'bad_input', message: problem });
  const inputText = JSON.stringify(input);
  // Checked here, because the task must keep the whole input.
  if (inputText.length > MAX_TEXT) return answer(413, { error: 'input_too_long', message: `At most ${MAX_TEXT} characters as JSON` });

  const given = headers['idempotency-key'];
  if (given !== undefined && !/^[\x21-\x7e]{1,200}$/.test(given)) return answer(400, { error: 'bad_idempotency_key' });
  const inputHash = sha256(inputText);
  const id = randomBytes(16).toString('hex');
  const store = await openStore();
  const task = await store.insertTask({
    id, owner, inputHash, inputText, stepsTotal: steps, now: now(),
    // The hash keeps callers apart, and keeps upper and lower case apart: = in ZCQL does not.
    idemKey: sha256(`${owner}\n${given === undefined ? randomUUID() : given}`)
  });
  if (task.inputHash !== inputHash) return answer(422, { error: 'idempotency_key_reused', message: 'This key belongs to a task with other input' });

  const deps = { store, now, log };
  let marks = [];
  try {
    if (task.id !== id) marks = await store.getMarks(task.id, { withData: true });
    await nudge(task, marks, deps);
  } catch (err) {
    // The task is stored, so the sweep will find it. The caller gets the ID either way.
    log('Could not start the task yet', task.id, err && err.code, err && err.message);
  }
  return answer(task.id === id ? 202 : 200, describe(task, marks, now()));
}

async function handle(request) {
  const { method, path, headers, env, openStore, now, log } = request;
  const match = /^\/tasks(?:\/([^/]+)(?:\/(result|cancel))?)?$/.exec(path);
  if (!match) return answer(404, { error: 'not_found' });
  const [, id, action] = match;
  const wanted = !id || action === 'cancel' ? 'POST' : 'GET';
  if (method !== wanted) return answer(405, { error: 'method_not_allowed' }, { Allow: wanted });

  const owner = whoCalls(headers['x-api-key'], env.CALLER_KEYS);
  if (!owner) return answer(401, { error: 'wrong_or_missing_key' });
  if (!id) return create({ ...request, owner });

  // An ID of someone else gets the same answer as an ID that does not exist.
  const unknown = answer(404, { error: 'no_such_task' });
  if (!/^[0-9a-f]{32}$/.test(id)) return unknown;
  const store = await openStore();
  const task = await store.getTask(id);
  if (!task || task.owner !== owner) return unknown;

  if (action === 'cancel') await store.addMark(id, 'cancel', 0, { token: randomUUID(), now: now() });
  const read = () => store.getMarks(id, { withData: true });
  let marks = await read();
  const end = marks.find((m) => m.kind === 'end');

  if (action === 'result') {
    if (!end) return answer(409, { error: 'not_finished', ...describe(task, marks, now()) }, { 'Retry-After': '2' });
    if (end.data.state !== 'done') return answer(410, { error: 'no_result', state: end.data.state });
    return answer(200, end.data.result);
  }

  if (!end) {
    try {
      // Asking about a task also looks after it: one that was never started gets its job now.
      await nudge(task, marks, { store, now, log });
      if (action === 'cancel') marks = await read();
    } catch (err) {
      log('Could not look after the task', id, err && err.code, err && err.message);
    }
  }
  return answer(action === 'cancel' && !marks.some((m) => m.kind === 'end') ? 202 : 200, describe(task, marks, now()));
}

module.exports = { handle, whoCalls };
