# Developing WebGPT for Chrome

Install the workspace once with `npm ci` at the repository root. The application contains a TypeScript Manifest V3 service worker, a consent page, and a React side panel. The sibling backend repository supplies a local MCP package with Playwright and a separate service for the side-panel planner, Pomerado and library.

## Trace a session

1. A local client launches [local-connect.html](apps/extension-host/src/local-connect.html) with a port and one-use ticket in the fragment. The page removes it immediately. [LocalClients](apps/extension-host/src/local.ts) opens a fresh loopback control connection and sends the profile UUID. For the independent paired route, [background.ts](apps/extension-host/src/background.ts) loads the profile UUID and credential for the build target, then opens the configured control WebSocket, and sends a hello. Ping frames and a reconnect alarm keep the paired link available.
2. [connections.ts](apps/extension-host/src/connections.ts) receives a pending request. Only the extension's own [picker](apps/extension-host/src/connect.ts) in the designated tab can accept or reject that request. It never receives the relay credential.
3. [TabPicker](apps/extension-host/src/bridge/tabPicker.ts) rechecks availability. [TabRegistry](apps/extension-host/src/bridge/tabRegistry.ts) and [TabGroupManager](apps/extension-host/src/bridge/tabGroupManager.ts) track ownership and Chrome group changes.
4. [ClientSession](apps/extension-host/src/bridge/clientSession.ts) routes the approved client's raw CDP commands over a dedicated, one-use relay at the same origin as the control socket. [cdpPolicy](apps/extension-host/src/bridge/cdpPolicy.ts) blocks browser-wide changes and target discovery outside that session.
5. The [panel](apps/extension-host/sidepanel-app/src/App.tsx) reads a sanitized session list, transcript and activity. A first message opens a picker through the service. Later turns, Stop and question replies use the same session ID. Disconnect drops that client's tab ownership.
6. The paired service sends each verified `export_file` CSV immediately in a **CSV ready** assistant message. Other named attachments arrive in the final reply or the partial reply at the time limit. A failed or manually stopped turn drops pending attachments. Keep rendering earlier file cards independently of the turn status.
7. Each item in an assistant message’s `files` array has `name`, the byte count `size` and `base64`. The route keeps the encoded bytes in a session cache and exposes just IDs, names and sizes in the transcript. A Download click requests one item from the worker and saves it using a temporary blob URL in the panel.

Each [Route](apps/extension-host/src/routes.ts) namespaces local session IDs inside the extension. [Diagnostics](apps/extension-host/src/diagnostics.ts) and the Copy button use the original run ID. Only the owning control connection receives those diagnostics. A session can emit 64 frames per minute, with the final four reserved for Stop and Disconnect. Debugger command failures are capped at three per minute. Keep the event and reason lists synchronized with the service. A failed or disconnected socket may lose its last event.

## Verify changes

```sh
npm test
npm run lint --workspace sidepanel-app
npm run smoke:extension
npm run build -- --slot qa
npm run smoke:extension
WEBGPT_HOSTED_ORIGIN=https://webgpt.example.test npm run build
npm run smoke:extension
```

`npm test` builds Dev by default and runs policy, protocol, pairing and transcript tests. The smoke check verifies the current unpacked manifest, target, network policy, worker imports, assets and license files. These checks do not connect to the example host. Unset `WEBGPT_HOSTED_ORIGIN` before local browser checks.

### Headless browser checks

Set `WEBGPT_TEST_CHROMIUM_EXECUTABLE` to an extension-capable Chromium or Chrome for Testing binary if Playwright's default Chromium is absent. The first two commands rebuild Dev. The third builds the hosted archive and tests a temporary extraction without pairing. Browser checks serve local fixtures and create disposable Chrome profiles. They require loopback connections and permission to launch a headless browser.

```sh
npm run test:chrome
npm run test:service
npm run package:store && npm run test:store
```

- `test:store` verifies unpaired setup, local launch, an approved CDP edit and release on client exit in the actual ZIP. Set `WEBGPT_TEST_SCREENSHOTS_DIR` for synthetic picker and panel previews.
- `test:chrome` exercises the local and paired paths with colliding IDs, independent disconnects and local browsing after paired-service loss. It uses a fixture relay and real Playwright CDP connections. It covers pairing, reconnection, consent, two simultaneous external clients, access restrictions, drag in and out, questions, Stop, follow-up and disconnect. It clicks **Download** and verifies the saved name and bytes. Set `WEBGPT_TEST_DOWNLOAD_FILE` to an absolute file path to use a specific fixture in place of the synthetic XML.
- `test:service` additionally requires an installed backend checkout at `../webgpt-backend` or `WEBGPT_BACKEND_DIR`, the backend's supported Node.js version and its browser worker sandbox. It uses the backend's stdio MCP CLI and SDK against a temporary service home on a random port. The planner, capability author and reviewer are scripted. The service, browser workers, verification, publication and page effects are real. This check uses no model account or pre-existing Chrome profile.

The service test also saves a named UTF-8 report through `browser_evaluate`, clicks its download button and compares the downloaded bytes and filename. It uses a synthetic XML larger than 64 KB by default. To replay an existing XML, set `WEBGPT_TEST_DOWNLOAD_FILE` to its absolute path. The test prints the SHA-256 of the saved copy.

The service test runs both directions with a fresh service home and Chrome profile for each. Each profile has two independently approved tab groups. The labels `Claude` and `Codex` identify scripted stdio clients using the real MCP SDK.

| Teaching session | Reuse session |
| --- | --- |
| External client labeled Claude | Existing side-panel chat |
| Side-panel chat | External client labeled Codex |

Short teaching calls wait for the next decision, and the test asserts zero status or wait calls. The teaching planner answers an evidence request, asks for a revision, verifies a draft tool and publishes a skill pinned to that tool. The other planner discovers and loads the skill, edits its own tab, inspects a checkpoint and resumes. Both tests verify the actual saved values, a third untouched tab, receipt digests and absence of extra author or reviewer calls.

Both planners call `webgpt_session` with `diagnostics: "mint"`. The teacher sees the filtered planner and Pomerado exchange. The consumer sees its own skill and tool events. The tests compare the returned run IDs to the IDs copied from Sessions using a test-only clipboard. They check each run's `events.jsonl` and `timeline.md` and each teaching attempt's `conversation.jsonl` and `conversation.md`.

When updating the vendored bridge, record the exact upstream revision, review its method policy and keep [the notices](apps/extension-host/src/bridge/UPSTREAM.md) in the distribution.

### Verify a release

From this repository, point the test at the installed backend, unpacked extension, Chromium executable and bundled Node binary. Only the disposable copy of the extension gets a temporary service port.

```sh
WEBGPT_BACKEND_DIR="$INSTALLED_BACKEND" \
WEBGPT_TEST_EXTENSION_DIR="$INSTALLED_EXTENSION" \
WEBGPT_TEST_CHROMIUM_EXECUTABLE="$CHROMIUM_EXECUTABLE" \
WEBGPT_TEST_RUNS_DIR="$TMPDIR/webgpt-release-proof-$(date +%s)" \
"$BUNDLED_NODE" scripts/test-service.mjs
```

Omit `WEBGPT_TEST_RUNS_DIR` to discard all fixtures. If set, it must name a new directory. A successful run exports four redacted synthetic histories under `runs/`. The test never exports the Chrome profiles, service credentials or capability stores.
