# Runtime Hosts

WebGPT is split into shared runtime packages and host apps.

The shared packages define what WebGPT is:

```text
@webgpt-mundhada/page-runtime
  In-page JavaScript: extractor, runner, WebMCP bridge, connector tools, site adapters.

@webgpt/controller-core
  Host-agnostic planner command loop: start, extract, act, replay, pause, done.

@webgpt-mundhada/planner-http-adapter
  Default HTTP adapter for WebGPT-compatible planner backends.
```

The host apps define where WebGPT runs:

```text
@webgpt/extension-host
  Chrome extension host with sidepanel UX, Chrome APIs, runtime auth, and extension packaging.

@webgpt/browserbase-host
  Local Node CLI/API host that runs WebGPT inside Browserbase cloud browsers.
```

## Host-Agnostic Loop

Both hosts use the same loop:

```text
goal
  -> runtime host
  -> @webgpt/controller-core
  -> state extraction through host runtime
  -> planner backend through @webgpt-mundhada/planner-http-adapter
  -> command execution through host runtime
  -> post-action state extraction
  -> next planner command
```

The backend stays responsible for planning. The active host stays responsible for browser execution, lifecycle, auth gates, and local event reporting.

## Extension Host

The extension host lives in `apps/extension-host`.

It owns:

- Chrome MV3 manifest and service worker
- sidepanel UI
- Chrome tab/frame discovery
- content-script injection with `chrome.scripting.executeScript`
- extension bridge script `apps/extension-host/src/content-scripts/agent.js`
- Chrome session storage and sidepanel event broadcasting
- Google Sheets and Microsoft Excel runtime auth/execution
- extension packaging into `apps/extension-host/dist-extension`

The extension host source imports shared WebGPT packages by package name:

```js
import { createControllerCore } from "@webgpt/controller-core";
import { EXTENSION_CONTENT_SCRIPT_FILES } from "./runtime/contentScriptFiles.js";
import { createWebGptPlannerAdapter } from "@webgpt-mundhada/planner-http-adapter";
```

The build script copies shared package source into `dist-extension/background/` and rewrites those bare package imports to local dist paths so Chrome can load the unpacked extension without workspace-aware module resolution.

## Browserbase Host

The Browserbase host lives in `apps/browserbase-host`.

It owns:

- Browserbase session creation
- Playwright CDP connection
- initial URL navigation
- direct page-runtime injection into Playwright frames
- an in-memory session store
- console and JSONL event logging
- Browserbase Live View URL reporting
- CLI/API entrypoint for cloud runs and bench tests

The Classic Browserbase host calls `WebGPTExtractState` and `WebGPTRunner` through Playwright `frame.evaluate`.

Live runs require:

```text
BROWSERBASE_API_KEY
BROWSERBASE_PROJECT_ID
```

These can be supplied through the shell or ignored `.env.local` files at the repository root or `apps/browserbase-host/.env.local`.

The interactive `--planner codex` CLI attaches to an existing Browserbase page
through a page-scoped CDP session. It passes that transport and the verified
built extension assets to the same page verifier as Chrome. The local planner
package owns the shared Codex conversation, Pomerado, Guardian, adapter
registry, and trace. Browserbase checks the selected document before and after
operations. A new chat picks up a fresh document and can reuse the verified
adapter from the same registry. The deployed queue continues to use its Classic
runner. See [local Codex setup](../../README.md#local-codex-on-an-existing-browserbase-page).

## Host Feature Matrix

| Feature | Extension Host | Browserbase Host V1 |
| --- | --- | --- |
| Browser DOM state extraction | yes | yes |
| Built-in DOM actions | yes | yes |
| Page-runtime site adapters | yes | yes |
| Connector tools | yes | yes |
| WebMCP discovery/read tools | yes, when Chrome enables WebMCP | yes, when remote Chrome enables WebMCP |
| WebMCP mutation policy | covered by run-start consent | covered by run-start consent |
| Replay batches | yes | partial |
| Human hint / ask-human pause | sidepanel UX | terminal status + Live View |
| Success confirmation | sidepanel UX | auto-confirm by default, configurable |
| Browserbase Live View | no | yes |
| Chrome sidepanel | yes | no |
| Chrome user session cookies | yes | no |
| Browserbase Context auth persistence | no | not yet |
| Google Sheets runtime | yes | no |
| Microsoft Excel runtime | yes | no |
| Scheduler | no | not yet |
| Email summaries | no | not yet |

## Page Runtime Sharing

`@webgpt-mundhada/page-runtime` is the important shared boundary.

Both hosts inject the same canonical `PAGE_RUNTIME_SCRIPT_FILES` order. The
extension-owned `contentScriptFiles.js` composition appends `agent.js`; the
Browserbase host does not. That means the WebMCP bridge and any site adapter or
connector tool added under `packages/page-runtime/src/content-scripts/adapters/`
are available in both hosts as long as they are pure page JavaScript.

`content-scripts/webMcp.js` discovers only tools owned by the current frame and re-discovers the live handle before invocation. The extension and Browserbase hosts assign numeric frame IDs and remove only that host routing field before page execution; WebMCP `executor`, route metadata, and exact nested `arguments` remain intact. Browserbase support depends on the remote browser exposing `document.modelContext`.

Page-runtime files must not rely on unguarded `chrome.*`. Chrome-specific bridge behavior belongs in `apps/extension-host/src/content-scripts/agent.js`.

Node hosts that need file paths should use:

```js
import { resolvePageRuntimeScriptPath } from "@webgpt-mundhada/page-runtime/node";
```

Browser-safe consumers should use:

```js
import { PAGE_RUNTIME_SCRIPT_FILES } from "@webgpt-mundhada/page-runtime";
```

## Keeping Hosts Movable

The host apps are intentionally shaped like external apps even while they live in this monorepo.

Rules:

- Host apps import shared WebGPT code through `@webgpt/*` package names.
- Host apps do not reach into `packages/*/src` with relative imports.
- Shared packages do not import host-specific modules.
- Chrome APIs stay in `apps/extension-host`.
- Browserbase and Playwright APIs stay in `apps/browserbase-host`.
- Node-only helpers live behind explicit package subpaths such as `@webgpt-mundhada/page-runtime/node`.

This keeps it boring to move a host into a private repo later: copy the host
app, keep the declared package dependencies, install, and run.

## Bench Testing

### Codex local teaching host

The private WebGPT plugin can use page-runtime without a backend planner. Its
task-scoped browser run observes/projects crude state locally and calls one
batched executor. `@webgpt-mundhada/page-runtime/node` publishes the versioned
`GENERIC_ACTION_CONTRACT`: click, fill, press, scroll, wait, goto and extract.
Native select uses fill with extracted option values/labels; custom comboboxes
need observation between typing and selecting newly revealed options.

The plugin owns teaching mode, privacy-safe model projection, private recording,
logical final report validation, and a separate host-only artifact upload. The
page package owns DOM mechanics and schemas, not upload policy or adapter
generation. The Chrome extension and Browserbase Codex CLI share the local
planner's teaching coordinator and reviewed adapter registry format.
The backend's `/teaching-artifacts` API is a temporary memory-only evidence store,
separate from planner run sessions and successful-run replay artifacts.

The Browserbase host doubles as an integration bench harness:

```bash
npm run cloud:run -- --url "https://example.com" --goal "Extract the page title" --backend http://localhost:3000
```

Default eProcure bench:

```bash
npm run cloud:run -- --eprocure --backend http://localhost:3000
```

This lets Codex or a developer run real browser-agent tests against real websites, inspect `.webgpt-cloud-runs/*.jsonl` plus backend planner artifacts, and improve the page runtime without manually reloading the Chrome extension.
