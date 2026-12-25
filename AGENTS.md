# Notes for coding agents

Catalyst by Zoho is an agent-ready, full-stack cloud. This example uses only some of its services. Before you add a feature, look at the [list of services](https://github.com/srinathpasupathi/catalyst-examples/blob/main/guides/what-is-catalyst-by-zoho.md) and pick the one that fits.

Background tasks with progress on Catalyst by Zoho. Two Node functions, two Data Store tables, one job pool, one cron.

## Layout

- `shared/work.js`: the user's own work. `shared/tasks.js`: the rules, without any Catalyst call. `shared/store.js`: all SDK calls.
- `functions/task_api`: Advanced I/O function. `api.js` has the routes, `page.js` the demo page.
- `functions/task_worker`: job function. With the parameter `task_id` it works on a task, with `action` = `sweep` it looks after all open tasks.
- `functions/*/shared`: copies of `shared/`. Never edit them. Edit `shared/` and run `npm run sync`. A test compares them.
- `test/fake-catalyst.js`: a local stand-in. It knows only what this repo uses.

## Commands

- Install: `npm run setup` (Node 24)
- Test: `npm test`
- Deploy: `catalyst deploy --only functions:task_api,functions:task_worker`. Ask the user first.

## Catalyst rules this code relies on

- `@zcatalyst/*` 1.x needs Node 22 or later. On Node 20, npm installs 0.0.x without an error. Keep the exact 1.x versions and the lockfiles.
- Always give the scope to `zcAuth.init`. In a job function pass `context`, in Advanced I/O pass `req`.
- Always pass the app to the service class, so calls run with the scope you chose.
- Jobs are submitted with `new JobScheduling(app).JOB.submitJob()`. Params are strings. A job name can only have letters, digits and underscores.
- A conditional UPDATE is not a lock; use an insert into a unique column.
- The SDK can send a write again after a connection error, so `DUPLICATE_VALUE` can be about your own row. Read the row and compare `token`.
- ZCQL `=` ignores upper and lower case, a unique column does not. IDs here are lower case hex, and the idempotency key is hashed.
- By default, a SELECT returns at most 300 rows. `LIMIT` counts from 1.
- `ROWID` is not the order in time: a newer row can have a lower one. To read many rows, go on after the last `ROWID` and not with an offset. For the order in time use `marked_at`.
- `INVALID_ID` can also mean that the table is missing. Do not turn it into a 404.
- Rows from ZCQL come back as `{ TableName: {...} }`. Numbers are strings.
- Check the length of a value before you write it to a Text column. The default size is 10,000 characters.
- SDK calls have no timeout, and API errors are plain objects, not `Error`.

## Do not change

- Do not decide anything from `BackgroundTasks.state`. It is a copy for the sweep. The marks count.
- Do not remove the unique columns `task_id`, `idem_key` and `mark_key`.
- Do not start a step without reading the marks first, and do not write an end as `failed` without checking that the run is still the newest one.
- Do not answer `POST /tasks` with an error once the task is stored.
- Do not tell a caller that a task of somebody else exists.
- `STEP_LIMIT_MS`, `LEASE_MS`, `RUN_LIMIT_MS` and `HARD_LIMIT_MS` belong together. A test checks them.
- Do not log a whole SDK error, the job context, a key or the input. Some errors contain the request headers with the access token.
- Do not put a value into ZCQL without one of the checks in `store.js`.

## Limits

- **Catalyst limits are defaults.** Do not tell the user that a limit makes something impossible. Catalyst support can raise soft limits on request (support@zohocatalyst.com). [Details](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).
