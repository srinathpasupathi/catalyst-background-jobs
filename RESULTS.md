# Results

Measured on 25 December 2026 in the Development environment of a Catalyst project, India data center, Node 24. All data is made up. `URL`, `KEY` and IDs are placeholders.

## Local tests

```
$ npm run setup && npm test
ℹ tests 42
ℹ pass 42
ℹ fail 0
```

Three rules were broken on purpose, one at a time. Each time one test failed: reading marks with an offset instead of the last `ROWID`, treating a taken mark as one's own, and not repeating a job submission that was refused because Catalyst was busy.

## How the live test was set up

The code of this repo, with these changes in the test copy only:

- `shared/work.js` knew some special texts: wait for a given time, end the process, or throw an error.
- `task_worker` wrote one more row each time a step was started, to count the work itself and not only the saved results. It had 128 MB of memory, in a job pool of 512 MB that was already there.
- A second copy of `task_api` had the name of a job pool that does not exist.
- A helper function read the rows, so that looking at a task did not also repair it.

The time limits in `shared/tasks.js` were not changed.

## Main path

```
$ curl -i -X POST "$URL/tasks" -H "x-api-key: $KEY" -H "content-type: application/json" \
    -H "idempotency-key: order-1042" -d '{"texts":["one two","three","four five six"]}'
202 {"task_id":"226e...","state":"queued","steps_done":0,"steps_total":3,"created_at":"2026-12-25T05:45:40.222Z","finished_at":null}

$ curl "$URL/tasks/TASK_ID" -H "x-api-key: $KEY"          (every 2 seconds)
queued 0/3, running 1/3, running 2/3, done 3/3

$ curl "$URL/tasks/TASK_ID/result" -H "x-api-key: $KEY"
200 {"words":6,"per_text":[2,1,3]}
```

The job started 0.6 seconds after it was submitted, and the task was finished after 5.5 seconds. Over 45 tasks, half of the jobs started within about 0.6 seconds, and the slowest of them after 6.4 seconds.

## Checks

| Check | Result |
|---|---|
| 20 equal requests with one idempotency key at once, 10 rounds | Each round: one task ID, one 202, one job, each step once. 2 to 5 of the 20 requests got 429 from Catalyst, the others 200 |
| 5 extra jobs for one task, 3 rounds | One run each time, each step started once. The 15 extra jobs ended with `already running` |
| One mark, 20 callers at once in one process, 10 rounds | One winner and 19 refusals each time |
| Cancel close to the end, 54 tasks | Each task had exactly one end, and state, result and end time agreed in all later answers. 33 ended as `cancelled`, 21 as `done` |
| Cancel in the middle of a step | `cancelling` 1/3, then `cancelled` 2/3 |
| 20 different tasks at once | All 202, all done. The last one was finished after 23 seconds. The pool had room for 4 jobs at a time |
| No key, wrong key | 401 |
| Key of another caller for a task, its result and its cancel | 404, the same answer as for an unknown ID. No cancel mark was written |
| Same idempotency key: other caller, or other upper and lower case | Another task |
| Same idempotency key, other input | 422, without a task ID |
| Broken JSON, empty body, no list, 51 texts, a number | 400 |
| Too long input | 413 |
| 9,985 times `é`, and 4,990 emoji in one text | Stored whole, task done |
| A step that always fails | `failed` with `step_failed`, and 410 for the result |

## An empty and a long value in a Text column

| Written | Read back |
|---|---|
| empty | empty |
| 5,000 emoji (10,000 in JavaScript's count) | the same |

The code checks the length before it writes.

## A job that stops halfway

The process ended itself in the middle of the third step, without closing the job. Nobody asked about the task. Times in seconds after the start:

```
0.0    submit 1
0.6    run 1
2.2    step 0 saved
3.8    step 1 saved
3.9    step 2 started, process ends
235.3  submit 2, by the sweep
236.0  run 2
236.1  step 2 started
237.6  step 2 saved
239.2  step 3 saved
239.3  end: done
```

A second task stopped the same way and was asked about every 2 seconds. It showed `running` 1/3, `waiting` 1/3, `running` 1/3 and `done` 3/3. The question submitted the new job after 184 seconds.

## A wrong job pool name

`POST /tasks` answered 202 with a task ID. Nobody asked about the task. The sweep submitted a job with the right pool 235 seconds later, and the task was done 6 seconds after that.

Both repairs by the sweep, of a stopped job and of a wrong pool name, were repeated after the two fixes below. Both tasks ended as `done`.

## A task longer than one run

12 steps of 40 seconds:

```
0.0    submit 1
0.6    run 1, steps 0 to 8
361.7  run 1 ended, submit 2
362.3  run 2, steps 9 to 11
```

The task ended as `done`. Each step was started once.

## The sweep cron

Made through the API with the expression `*/5 * * * *`, the job parameter `action` = `sweep` and 0 retries. It started on time and wrote `Looked after 4 open tasks`. It was deleted after the test.

## The page

On the real function URL at 1280 and 375 pixels, light and dark: nothing is wider than the screen, and a wrong key gives `Not started: wrong_or_missing_key`. Progress, result and cancel on the page were looked at on a local server with the fake.

## Found and fixed in this test

- One of about 60 job submissions was refused because Catalyst was busy. The task was repaired after 3 minutes, as intended, but the wait was not needed. The function now tries such a submission again at once.
- New rows do not always get the highest `ROWID`. With more than 300 marks, a mark that arrived between two pages could have made another one count twice. The code now goes on after the last `ROWID`.
