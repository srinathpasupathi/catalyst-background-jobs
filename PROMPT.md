# Setup prompt

Open this folder in Claude Code, Codex or Cursor on a machine with Node 24 and the Catalyst CLI, and paste this:

```text
Set up this background task API in my own Catalyst by Zoho project. Read README.md and AGENTS.md first.

1. Check that Node is version 22 or later, that the Catalyst CLI is installed and that I am logged in. If not, tell me what to run.
2. Show me my Catalyst projects and ask which one to use. Do not pick one yourself. Run catalyst init for it and keep the existing catalyst.json.
3. Create the two tables exactly as in README.md. If you cannot create tables, give me the steps for the console and wait. Check with me that task_id and idem_key in BackgroundTasks and mark_key in TaskMarks are unique columns.
4. Guide me through the job pool background_tasks in the console.
5. Ask me what the work should be, and write plan, doStep and combine in shared/work.js. Split it into steps of well under a minute, pass the signal on, and make each step safe to run twice. Add tests. If I do not know yet, keep the word count. Then run npm run sync.
6. Run npm run setup and npm test. Stop if a test fails.
7. Copy both catalyst-config.example.json files to catalyst-config.json in the same folders. Ask me for the names of the callers and tell me to run npm run new-key for each one myself. I put the hashes into CALLER_KEYS. Do not ask me to paste a key into this chat, and do not commit these files.
8. Tell me what will be deployed and where, and ask me before you run: catalyst deploy --only functions:task_api,functions:task_worker
9. Guide me through the cron that submits task_worker every 5 minutes with the job parameter action = sweep.
10. Help me try it: start a task on the page, watch the progress, cancel one, and send the same idempotency key twice.
```
