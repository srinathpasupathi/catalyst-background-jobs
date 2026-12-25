'use strict';

// YOUR WORK GOES HERE. The rest of the repo does not know what a task is about.
//
// A task is a list of steps. Each step gets its own time limit, and its result is saved before the next one starts.
// A step can run more than once (after an error or a crash), so make it safe to repeat.
// The example counts the words in a list of texts, one text per step.
const { setTimeout: sleep } = require('timers/promises');

const MAX_TEXTS = 50;

// Checks what the caller sent. Returns { input, steps } or { problem }. Runs in the API, so keep it quick.
function plan(body) {
  const texts = body && body.texts;
  if (!Array.isArray(texts) || !texts.length || texts.length > MAX_TEXTS || !texts.every((t) => typeof t === 'string')) {
    return { problem: `texts must be a list of 1 to ${MAX_TEXTS} strings` };
  }
  return { input: { texts }, steps: texts.length };
}

// Does step number i, counted from 0. Returns something that JSON can hold. Stop when the signal aborts.
async function doStep(input, i, signal) {
  await sleep(1500, undefined, { signal }); // stands in for slow work, so that you can watch the progress
  return { words: (input.texts[i].match(/[\p{L}\p{N}]+/gu) || []).length };
}

// Makes the final result from the results of all steps, in order.
function combine(results) {
  return { words: results.reduce((sum, r) => sum + r.words, 0), per_text: results.map((r) => r.words) };
}

module.exports = { plan, doStep, combine };
