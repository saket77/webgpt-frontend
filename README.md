# WebGPT Patchwork

WebGPT gives Codex a side panel and browser tool for the selected Chrome tab.
The existing WebSocket forwards commands to the extension's `chrome.debugger`
connection. Browserbase connects to an already-open page over CDP and uses the
same browser tool. The Desktop Codex plugin uses Codex's native browser tools.

Tab attachment and navigation update the selected document binding. Codex
requests DOM, accessibility, or screenshot evidence when a task calls for
it. The verifier reads declared fields locally during a stage and returns a
status, a choice, or the requested result.

## Local Chrome

1. Start the Patchwork backend using its development instructions.
2. Run `npm ci` and `npm run build` in this checkout.
3. Enable developer mode in Chrome and load
   `apps/extension-host/dist-extension` as an unpacked extension.
4. Open the Patchwork side panel on the selected tab and send a goal. The
   default backend uses HTTP port 4380 and WebSocket port 4381.
5. Use **Stop** to interrupt a turn. Follow-up messages continue the same chat.

## Browserbase

The CLI loads the sibling `../webgpt-backend` package by default.
Set `WEBGPT_CODEX_PLANNER_ROOT` to another backend package root if needed.
Set `BROWSERBASE_CONNECT_URL` privately to the secure CDP WebSocket
endpoint for an existing Browserbase session. The URL passed to the CLI must
match one selected page already open in that session.

```sh
npm run cloud:run -- --url "$SIGNED_IN_PAGE_URL" --goal "Prepare an unsent test draft"
```

Use `:stop` in the interactive terminal to interrupt the turn.

## Reviewed adapters

The backend discovers matching reviewed tools by document binding and runtime
identity. The runner loads exact approved source when the model calls a tool.
New adapters use a versioned `runStage({ page, input, workflow })` function and
a manifest declaring stage checks, effects, controls, and navigation. Older
reviewed scripts use a lazy compatibility loader on invocation.

The shared runner and CDP driver live in `packages/page-runtime`. External
consumers can use them with an authorized browser session. The independent
Stagehand fixture is in `test/patchworkStagehand.test.mjs`.

Chrome and Browserbase start with generic layers. Changing the runtime
version or digest means a previous approval cannot be reused automatically.
The host must receive an artifact reviewed for the current runtime.

Run `npm test`, `npm run smoke:extension` and `npm run smoke:cloud` for
development checks. The [optional cloud service](apps/webgpt-cloud-service/README.md)
queues one-turn Browserbase runs. See [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md)
and [LICENSE](./LICENSE).
