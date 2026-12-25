'use strict';

const http = require('http');
const { createHash } = require('crypto');
const { startFake } = require('./fake-catalyst');
const schema = require('./schema');
const api = require('../functions/task_api');

const KEYS = { shop: 'shop-test-key', blog: 'blog-test-key' };
const TEXTS = ['one two', 'three', 'four five six'];

// Runs the real API function behind a local server, with the fake behind the real SDK.
async function setup() {
  const fake = await startFake(schema);
  process.env.JOB_POOL = 'background_tasks';
  process.env.CALLER_KEYS = Object.entries(KEYS).map(([name, key]) => `${name}:${createHash('sha256').update(key).digest('hex')}`).join(',');
  const server = http.createServer((req, res) => { Object.assign(req.headers, fake.catalystHeaders); api(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  async function call(method, path, { key = KEYS.shop, body, idem } = {}) {
    const res = await fetch(url + path, {
      method,
      headers: { ...(key ? { 'x-api-key': key } : {}), ...(idem ? { 'idempotency-key': idem } : {}) },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text && res.headers.get('content-type').includes('json') ? JSON.parse(text) : text };
  }
  return {
    fake, call, url,
    start: (options) => call('POST', '/tasks', { body: { texts: TEXTS }, ...options }),
    marks: (kind) => fake.tables.TaskMarks.filter((m) => m.kind === kind),
    reset() {
      fake.tables.BackgroundTasks.length = fake.tables.TaskMarks.length = fake.jobs.length = fake.calls.length = 0;
      fake.before = fake.after = null;
    },
    stop() { fake.stop(); server.closeAllConnections(); server.close(); }
  };
}

module.exports = { setup, KEYS, TEXTS };
