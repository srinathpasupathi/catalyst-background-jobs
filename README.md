# Background jobs with progress on Catalyst by Zoho

A start-now, ask-later API for work that takes longer than a web request, on [Catalyst by Zoho](https://catalyst.zoho.com/): `POST /tasks` answers at once with a task ID, a Catalyst job does the work in steps, and `GET /tasks/ID` shows how far it is.

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

**About Catalyst by Zoho:** it is an [agent-ready, full-stack cloud](https://catalyst.zoho.com/). One project brings front-end hosting, functions, app hosting, databases, file storage, sign-in, jobs, events and AI services. Coding agents can work with it through [agent skills](https://catalyst.zoho.com/catalyst-agent-skills.html), an [MCP server](https://docs.catalyst.zoho.com/en/ai-toolkit/catalyst-mcp-server/overview/) and a [CLI mode without prompts](https://docs.catalyst.zoho.com/en/ai-toolkit/ni-cli/motivation/).

By default, an Advanced I/O function [stops after 30 seconds](https://docs.catalyst.zoho.com/en/serverless/help/functions/advanced-io/), a job function [after 15 minutes](https://docs.catalyst.zoho.com/en/serverless/help/functions/job-functions/). This example:

- Starts one task for one idempotency key, however often the request is repeated.
- Saves the result of each step. If a job dies halfway, the next one goes on from the last finished step.
- Does the work once when a job starts twice.
- Hands over to a new job after 6 minutes, so a task as a whole can take longer than one job may run.
- Finds tasks whose job could not be submitted, and submits it again.
- Stops at the next step when you cancel.

The example work is harmless: it counts the words in a list of texts, one text per step. Put your own into one file, `shared/work.js`.

## Status

Tested live on 25 December 2026 in the Development environment of a Catalyst project in the India data center, and locally with 42 automated tests on Node 24. [RESULTS.md](RESULTS.md) has the commands and the outputs.

- **Seen live:** start, progress, result and cancel. 20 equal requests at once gave one task and one job, in 10 of 10 rounds. Five extra jobs for one task did no work. A job that stopped halfway was continued from the last finished step, twice by the sweep and once by a question. A task with a wrong job pool name was repaired by the sweep, twice. A task of 8 minutes was handed over to a second job after 6 minutes.
- **Only tested locally:** a call to Catalyst that hangs, an old job that wakes up after another one took over, and the end as `no_progress` after 5 jobs.
- **Not tested:** the Production environment, other data centers, and a sweep cron made in the console. The cron in the live test was made through the API.

The local tests run the real `@zcatalyst` packages over HTTP against a small fake of the Catalyst API (`test/fake-catalyst.js`).

## How it fits together

```
caller --> Advanced I/O function task_api --> Data Store: BackgroundTasks, TaskMarks
                    |                                 ^
                    | submits a job                   | one row for each finished step
                    v                                 |
             Job Scheduling ------> Job function task_worker
                    ^
                    | every 5 minutes: look after open tasks
                   cron
```

`BackgroundTasks` has one row for each task. What happens to the task is written to `TaskMarks`: job submitted, run started, step finished, cancel wanted, task ended. Each mark has a unique key, so of several jobs or requests that try the same thing at the same moment, one succeeds and the others see that it is taken.

## Quickest way

Clone this repo, open it in Claude Code, Codex or Cursor, and paste the prompt from [PROMPT.md](PROMPT.md).

## Doing it yourself

You need a Catalyst project, Node 24 and the Catalyst CLI (`npm install -g zcatalyst-cli`, then `catalyst login`).

1. In the Catalyst console, open Data Store and create two tables. The names have to match exactly.

   `BackgroundTasks`

   | Column | Type | Settings |
   |---|---|---|
   | `task_id` | Var Char, 32 | Is Mandatory, **Is Unique** |
   | `owner_name` | Var Char, 30 | Is Mandatory |
   | `idem_key` | Var Char, 64 | Is Mandatory, **Is Unique** |
   | `input_hash` | Var Char, 64 | Is Mandatory |
   | `input_text` | Text | Is Mandatory |
   | `steps_total` | Int | |
   | `state` | Var Char, 10 | Is Mandatory. `open` or `closed` |
   | `created_at` | BigInt | |
   | `finished_at` | BigInt | |

   `TaskMarks`

   | Column | Type | Settings |
   |---|---|---|
   | `mark_key` | Var Char, 60 | Is Mandatory, **Is Unique** |
   | `task_id` | Var Char, 32 | Is Mandatory |
   | `kind` | Var Char, 10 | Is Mandatory. `submit`, `run`, `step`, `cancel` or `end` |
   | `n` | Int | |
   | `token` | Var Char, 36 | Is Mandatory |
   | `marked_at` | BigInt | |
   | `beat_at` | BigInt | |
   | `ended_at` | BigInt | |
   | `data_text` | Text | |

   Times are in milliseconds since 1970. [Is Unique cannot be added later](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/columns/). Remove all permissions of the App User role on both tables: only the functions need them.

2. In the console, open Job Scheduling and create a [job pool](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/create-jobpool/) of type Function with the name `background_tasks`. Its memory [must be higher](https://docs.catalyst.zoho.com/en/job-scheduling/help/jobpool/key-concepts/) than the memory of `task_worker`, and it decides how many jobs run at the same time. The others wait.

3. Link the folder to your project. Check afterwards that the content of `catalyst.json` is unchanged. The project ID is in the [General settings](https://docs.catalyst.zoho.com/en/getting-started/set-up-a-catalyst-project/general-settings/) of your project, and the org ID is part of the [console URL](https://docs.catalyst.zoho.com/en/getting-started/catalyst-organizations/).

   ```sh
   catalyst init --org YOUR_ORG_ID -p YOUR_PROJECT_ID -ni
   ```

4. Install and test.

   ```sh
   npm run setup
   npm test
   ```

5. Copy the two configs, and make a key for each caller. Both copies are in `.gitignore`.

   ```sh
   cp functions/task_api/catalyst-config.example.json functions/task_api/catalyst-config.json
   cp functions/task_worker/catalyst-config.example.json functions/task_worker/catalyst-config.json
   npm run new-key -- shop
   ```

   | Variable | Function | Meaning |
   |---|---|---|
   | `CALLER_KEYS` | `task_api` | A list such as `shop:HASH,blog:HASH`. The command above prints the key and its entry for this list. Only the hash goes into the config |
   | `JOB_POOL` | both | The name of the job pool |

6. Deploy.

   ```sh
   catalyst deploy --only functions:task_api,functions:task_worker
   ```

7. Create a [pre-defined cron](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/submit-job-predefined-cron/) that runs every 5 minutes (as a cron expression, `*/5 * * * *`) and submits a job for `task_worker` to the pool, with the job parameter `action` = `sweep`. Set retries to 0, because the next run comes soon anyway. This finds tasks that nobody asks about any more.

8. Open the URL of `task_api` in a browser, enter the key and press Start.

## The API

Set `URL` to the URL of `task_api` without a slash at the end, and `KEY` to the key of a caller.

```sh
# Start a task
curl -i -X POST "$URL/tasks" -H "x-api-key: $KEY" -H "content-type: application/json" \
  -H "idempotency-key: order-1042" -d '{"texts":["one two","three","four five six"]}'

# Ask how far it is
curl "$URL/tasks/TASK_ID" -H "x-api-key: $KEY"

# Get the result
curl "$URL/tasks/TASK_ID/result" -H "x-api-key: $KEY"

# Stop at the next step
curl -X POST "$URL/tasks/TASK_ID/cancel" -H "x-api-key: $KEY"
```

The first three answer like this:

```
202 {"task_id":"3f0c...","state":"queued","steps_done":0,"steps_total":3,"created_at":"2026-12-25T06:00:00.000Z","finished_at":null}
200 {"task_id":"3f0c...","state":"running","steps_done":2,"steps_total":3, ...}
200 {"words":6,"per_text":[2,1,3]}
```

| State | Meaning |
|---|---|
| `queued` | No job has started yet |
| `running` | A job is working |
| `waiting` | A job stopped before the end. The next one goes on from the last finished step |
| `cancelling` | The job stops before the next step. If it was just finishing the last one, the task can still end as `done` |
| `done`, `failed`, `cancelled` | Finished. `failed` comes with an `error`: `step_failed`, `no_progress`, `step_result_too_long` or `result_too_long` |

| Answer | When |
|---|---|
| 200 instead of 202 for `POST /tasks` | The idempotency key was used before with the same input. You get that task |
| 400, 413 | Bad or too long input. Nothing was stored |
| 401 | Wrong or missing key |
| 404 | No such task, or it belongs to another caller. The answer is the same |
| 409 for the result | Not finished yet |
| 410 for the result | The task failed or was cancelled |
| 422 | The idempotency key was used before with other input |
| 429 or 503 | Catalyst is busy. Wait and try again, with the same idempotency key |

**Always send an idempotency key.** Without one, a request that you repeat after a lost answer starts a second task.

## Your own work

Change three functions in `shared/work.js`, then run `npm run sync` to copy the folder into both functions:

- `plan(body)` checks the request and says how many steps there are.
- `doStep(input, i, signal)` does one step and returns something that fits into JSON.
- `combine(results)` makes the final result.

Keep a step well below one minute. **A step can run more than once**, for example when a job dies after the work and before its result is saved. Its result is saved once, but a side effect, such as an email or a payment, can happen twice. Give those calls a key of their own, for example the task ID and the step number, if the other side supports that.

## What happens when something goes wrong

| Case | What happens |
|---|---|
| The same request arrives twice | One task, one job |
| Two jobs start for one task | Only one can add the mark for the run. The other one ends at once |
| The job cannot be submitted | If Catalyst is busy, the function tries again for a moment. If it still fails, the caller gets the task ID anyway, and the next question or sweep after 3 minutes submits it again |
| The function stops between storing the task and submitting the job | The next question or sweep submits it |
| A job dies halfway | After 3 minutes without a sign of life it counts as dead. The next question or sweep submits a new job |
| An old job wakes up after another one took over | It sees that and stops. If it had just finished a step, the step is not saved twice |
| A step throws an error or takes more than a minute | It is tried 3 times. Then the task ends as `failed` |
| 5 jobs in a row do not finish a single step | The task ends as `failed` with `no_progress`. The waits grow from 3 to 15 minutes, 45 minutes in total |
| A call to Catalyst hangs | The job ends itself after 10 minutes |
| Cancel and the last step come at the same moment | Whichever is written first counts, and all later answers agree |

## Things that can catch you out

- **Node 20 breaks this without an error.** The `@zcatalyst/*` 1.x packages need Node 22 or later. On Node 20, npm installs 0.0.x versions instead and says nothing. Use Node 24 and `npm run setup`, which uses the lockfiles.
- **This example takes up to 10,000 characters of input, and as many for the result**, as JSON. That is the default size of a [Text column](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/columns/). A list can have up to 50 texts and a request 64 KB, which are limits of this example. For more, put a file into Stratus and pass its name.
- **A job does not start at once.** It waits for room in the job pool. When the pool is full for 45 minutes, waiting tasks end as `no_progress`. Raise `MAX_SUBMITS` in `shared/tasks.js` if that can happen to you.
- **A step that ignores its signal goes on in the background** after its time is up, while the next try is already running. Pass the signal on to `fetch` and to timers.
- **Ask every few seconds, not in a tight loop.** Each question reads the Data Store, and by default Catalyst answers 429 when too many requests run at once.
- **A deploy replaces the environment variables** with those in `catalyst-config.json`. Keep the file complete, with all callers in it.
- **Some column names are reserved.** The Data Store refuses a column with the name `result`.
- **The tables grow.** Nothing is deleted. Input and results stay in the tables until you delete them. An idempotency key is remembered for as long as its task is there.

## When not to use this

- Your work always fits into a request. Answer directly.
- One single step takes more than a few minutes and cannot be split. The time limits in `shared/tasks.js` belong together, and by default a job function has to end after 15 minutes.
- You need thousands of steps. Each one is a row, and all rows of a task are read before each step.
- The API is open to strangers. There is no limit on how many tasks a caller may start.

## Limits

Limits of Catalyst itself that this repo mentions are defaults or what one test project showed, not fixed ceilings. Catalyst support can raise soft limits on request: write to support@zohocatalyst.com with your project, the limit and the number you need. See [Catalyst limits and how to raise them](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).

## Related examples

- [catalyst-cron-heartbeat](https://github.com/srinathpasupathi/catalyst-cron-heartbeat): get an alert when a scheduled job did not run
- [catalyst-discord-bot](https://github.com/srinathpasupathi/catalyst-discord-bot): answer Discord slash commands and send reminders
- [catalyst-feed-digest](https://github.com/srinathpasupathi/catalyst-feed-digest): read RSS and Atom feeds and make one digest a day
- [catalyst-page-analytics](https://github.com/srinathpasupathi/catalyst-page-analytics): count page views on a small website without storing who came

All examples, sorted by what you want to build: [catalyst-examples](https://github.com/srinathpasupathi/catalyst-examples).

## License

[MIT](LICENSE)
