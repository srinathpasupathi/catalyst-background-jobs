'use strict';

// A small page that starts a task and shows its progress. It calls the same API as everybody else.
const { createHash } = require('crypto');

const css = `
:root { color-scheme: light dark; --bg: #fff; --fg: #1c1f23; --soft: #5a626b; --line: #8a929b; --accent: #1558b0; --on: #fff; --track: #dfe3e8; }
@media (prefers-color-scheme: dark) { :root { --bg: #15181c; --fg: #eceff2; --soft: #a9b1ba; --line: #707a85; --accent: #8ab8f5; --on: #10151b; --track: #333a42; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 36rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
h1 { font-size: 1.4rem; margin: 0 0 .25rem; }
p { margin: .25rem 0 1rem; color: var(--soft); }
label { display: block; font-weight: 600; margin: 1rem 0 .25rem; }
input, textarea { width: 100%; font: inherit; color: inherit; background: transparent; border: 1px solid var(--line); border-radius: 6px; padding: .55rem .65rem; }
button { font: inherit; font-weight: 600; min-height: 44px; padding: 0 1.1rem; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: var(--on); margin: 1rem .5rem 0 0; }
button.second { background: transparent; color: var(--accent); }
button:disabled { opacity: .5; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
section { margin-top: 1.75rem; border-top: 1px solid var(--track); padding-top: 1rem; }
progress { width: 100%; height: 14px; accent-color: var(--accent); }
code, pre { font: 14px/1.5 ui-monospace, monospace; overflow-wrap: anywhere; white-space: pre-wrap; margin: .5rem 0 0; }`;

const js = `
const $ = (id) => document.getElementById(id);
const base = location.pathname.replace(/\\/*$/, '/');
const FINISHED = ['done', 'failed', 'cancelled'];
let current = null;
async function call(method, path, body, extra) {
  const res = await fetch(base + path, { method, body, headers: { 'x-api-key': $('key').value.trim(), 'content-type': 'application/json', ...extra } });
  let data = {};
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
const say = (text) => { $('status').textContent = text; };
function show(task) {
  $('task').hidden = false;
  $('id').textContent = task.task_id;
  $('bar').max = task.steps_total;
  $('bar').value = task.steps_done;
  say(task.state + ': ' + task.steps_done + ' of ' + task.steps_total + ' steps' + (task.error ? ' (' + task.error + ')' : ''));
  $('cancel').disabled = FINISHED.includes(task.state) || task.state === 'cancelling';
}
async function watch(id) {
  while (current === id) {
    await new Promise((r) => setTimeout(r, 2000));
    let answer;
    try { answer = await call('GET', 'tasks/' + id); } catch { say('No connection. Trying again.'); continue; }
    if (current !== id) return;
    if (answer.status === 429 || answer.status >= 500) continue;
    if (answer.status !== 200) return say('Stopped watching: ' + (answer.data.error || answer.status));
    show(answer.data);
    if (!FINISHED.includes(answer.data.state)) continue;
    if (answer.data.state === 'done') $('result').textContent = JSON.stringify((await call('GET', 'tasks/' + id + '/result')).data, null, 2);
    return;
  }
}
let attempt = null;
$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const texts = $('texts').value.split('\\n').filter((line) => line.trim());
  const body = JSON.stringify({ texts });
  // The same key again after a lost answer, so that a second click does not start a second task.
  if (!attempt || attempt.body !== body) attempt = { body, key: crypto.randomUUID() };
  $('start').disabled = true;
  $('result').textContent = '';
  try {
    const { status, data } = await call('POST', 'tasks', body, { 'idempotency-key': attempt.key });
    if (status !== 202 && status !== 200) { $('task').hidden = false; say('Not started: ' + (data.message || data.error || status)); return; }
    attempt = null;
    current = data.task_id;
    show(data);
    watch(current);
  } catch { $('task').hidden = false; say('No connection. Press Start again: it will not start twice.'); } finally { $('start').disabled = false; }
});
$('cancel').addEventListener('click', async () => {
  $('cancel').disabled = true;
  try {
    const { status, data } = await call('POST', 'tasks/' + current + '/cancel');
    if (status < 300) return show(data);
    say('Not cancelled: ' + (data.error || status));
  } catch { say('No connection.'); }
  $('cancel').disabled = false;
});`;

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Background task</title><link rel="icon" href="data:,"><style>${css}</style></head>
<body><main>
<h1>Background task</h1>
<p>Counts words, one line per step. The work goes on if you close this page.</p>
<form id="form">
<label for="key">API key</label><input id="key" type="password" autocomplete="off" required>
<label for="texts">Texts, one per line</label><textarea id="texts" rows="6" required>The quick brown fox
jumps over the lazy dog
One more line
and another one
to make it last a little longer</textarea>
<button id="start">Start</button>
</form>
<section id="task" aria-label="Progress" hidden>
<div role="status" id="status"></div>
<progress id="bar" value="0" max="1" aria-label="Steps done"></progress>
<code id="id"></code>
<div><button id="cancel" class="second" type="button" disabled>Cancel</button></div>
<pre id="result"></pre>
</section>
</main><script>${js}</script></body></html>`;

const hash = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': `default-src 'none'; style-src ${hash(css)}; script-src ${hash(js)}; connect-src 'self'; img-src data:; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};

module.exports = { html, headers };
