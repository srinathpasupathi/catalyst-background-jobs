'use strict';

const { openStore } = require('./shared/store');
const { runInTime, sweep } = require('./shared/tasks');
const work = require('./shared/work');

module.exports = async (jobRequest, context) => {
  try {
    const store = await openStore(context, { jobPool: process.env.JOB_POOL });
    const deps = { store, work, now: Date.now, log: console.error };
    if (jobRequest.getJobParam('action') === 'sweep') {
      const { seen, all } = await sweep(deps);
      console.log(`Looked after ${seen} open tasks${all ? '' : ', and ran out of time'}`);
      return context.closeWithSuccess();
    }
    const outcome = await runInTime(jobRequest.getJobParam('task_id'), deps);
    console.log('Job finished:', outcome);
    // "failed" is about the task, and it is saved. The job itself did what it should.
    if (outcome === 'stopped') context.closeWithFailure(); else context.closeWithSuccess();
  } catch (err) {
    // SDK errors can be plain objects and can carry request headers. Log these two fields only.
    console.error('Job failed', err && err.code, err && err.message);
    context.closeWithFailure();
  }
};
