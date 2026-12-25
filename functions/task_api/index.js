'use strict';

const { handle } = require('./api');
const { openStore, isBusy } = require('./shared/store');
const work = require('./shared/work');
const page = require('./page');

const MAX_BODY_BYTES = 64 * 1024;

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString('utf8');
}

function reply(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

module.exports = async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname.replace(/\/+$/, '');
    if (path === '' && req.method === 'GET') {
      res.writeHead(200, page.headers);
      return res.end(page.html);
    }
    const body = await readBody(req);
    if (body === null) return reply(res, 413, { error: 'body_too_large' });
    const { status, body: answer, headers } = await handle({
      method: req.method, path, headers: req.headers, body, env: process.env, work,
      openStore: () => openStore(req, { jobPool: process.env.JOB_POOL }),
      now: Date.now, log: console.error
    });
    return reply(res, status, answer, headers);
  } catch (err) {
    // SDK errors can be plain objects and can carry request headers. Log these two fields only.
    console.error('Request failed', err && err.code, err && err.message);
    if (isBusy(err)) return reply(res, 503, { error: 'busy' }, { 'Retry-After': '2' });
    return reply(res, 500, { error: 'internal_error' });
  }
};
