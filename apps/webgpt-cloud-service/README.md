# Browserbase queue

Run `npm run cloud:service` from the frontend workspace. The service stores
runs and daily routines in SQLite and executes queued work serially through
the same one-turn Codex runner as `npm run cloud:run -- --planner cloud`.

The runner loads `backend/codex-browser` from the sibling `webgpt-backend`
checkout or `WEBGPT_CODEX_PLANNER_ROOT`. Deployments need that package and
its dependencies on disk. `BROWSERBASE_CONNECT_URL` selects an existing
session. Without it, the provider creates a session using
`BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID`. Live runs can incur charges.

Defaults are port 3100 and `apps/webgpt-cloud-service/data/cloud-runs.sqlite`.
Use `WEBGPT_CLOUD_PORT` and `WEBGPT_CLOUD_DB_PATH` to override them.
The service defaults to loopback without a token and requires
`WEBGPT_CLOUD_ADMIN_TOKEN` in production. When configured, send it as a
bearer token. Keep session links, logs and database contents private.

## API

- `GET /health` checks the service.
- `POST /cloud-runs` accepts a JSON object with an HTTPS `url` and a text
  `goal`. Read status and results from `GET /cloud-runs/<id>`. The default
  event view is compact. Use `?events=full` or `?events=none` as needed.
- `POST /routines` accepts a named workflow such as the following. A daily
  schedule is optional. Routines with no schedule require a manual trigger.

```json
{
  "name": "Read a page title",
  "workflow": {
    "type": "cloud_run",
    "url": "https://example.com/",
    "goal": "Read the page title."
  }
}
```

Use `PATCH /routines/<id>` to change a workflow or schedule,
`POST /routines/<id>/trigger` to run it, and `GET /routines/<id>/triggers`
for history. The service skips retired template workflows. Replace their
workflow with an explicit `cloud_run` to resume them. Previously queued
template jobs fail before a browser session opens.

Optional routine notifications support the console and Gmail API. Configure
`WEBGPT_EMAIL_PROVIDER` explicitly when using Gmail credentials. Console
output can include private results.

Run `npm run cloud:cleanup` to preview which local service data and browser
event logs would be removed. Passing `-- --yes` deletes that local data.
