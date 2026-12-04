# WebGPT

![WebGPT icon](./apps/extension-host/src/icons/icon-128.png)

WebGPT is an open-source browser-agent runtime for AI browser agents.

It lets an AI planner observe a real browser page, extract structured page or runtime state, execute actions, pause for human confirmation, and replay successful workflows across multiple inputs.

Think of this repo as the frontend runtime system: shared in-page JavaScript, a host-agnostic controller loop, planner HTTP adapters, a Chrome extension host, and a Browserbase cloud-browser host.

Unlike one-off browser agents, WebGPT is built around a clean runtime/planner boundary:

- a runtime host owns browser execution
- the backend owns planning
- site adapters improve reliability on specific websites, including DOM-backed connector tools for high-friction page and document operations
- website-native WebMCP tools provide semantic page actions when the browser exposes them
- runtime adapters support non-DOM surfaces like Google Sheets and Microsoft Excel
- successful workflows can become replayable routines

## Featured Demo Series

[![Watch the first WebGPT demo](https://i9.ytimg.com/vi_webp/J1yGDs0M-gA/mq1.webp?sqp=CJjp2M8G-oaymwEmCMACELQB8quKqQMa8AEB-AH-CIAC0AWKAgwIABABGBUgRih_MA8=&rs=AOn4CLCyBim_PHlqGOERym-W9Y5fh5O9YQ)](https://youtu.be/J1yGDs0M-gA)
[![Watch the first WebGPT demo](https://i9.ytimg.com/vi_webp/J1yGDs0M-gA/mq1.webp?sqp=CJjp2M8G-oaymwEmCMACELQB8quKqQMa8AEB-AH-CIAC0AWKAgwIABABGBUgRih_MA8=&rs=AOn4CLCyBim_PHlqGOERym-W9Y5fh5O9YQ)](https://youtu.be/J1yGDs0M-gA)

The public Shorts series has seven demos showing WebGPT moving from repeatable browser routines into real work tools: websites, Microsoft Excel, Google Sheets, spreadsheet-to-browser workflows, Dotloop PDFs, guarded job-application drafting, and running the same runtime in a Browserbase cloud browser.

## Public Demos

| Demo | What it shows | Why it matters |
| --- | --- | --- |
| [1. WebGPT Routines: Philly Property Workflow](./docs/demos/demo-1-website-extraction.md) | WebGPT runs a Philadelphia property lookup and saves the successful path as a reusable routine | Browser agents should not rediscover the same workflow from zero every time |
| [2. WebGPT Works With Microsoft Excel](./docs/demos/demo-2-human-confirmation.md) | WebGPT connects to Microsoft Excel through settings, then creates a sample expense sheet with rows and a total cell | WebGPT can operate real work tools through API-backed runtime surfaces |
| [3. WebGPT Works Across Excel And Google Sheets](./docs/demos/demo-3-spreadsheet-runtime.md) | WebGPT handles spreadsheet tasks across Microsoft Excel and Google Sheets after OAuth is connected | One planner loop can work across multiple spreadsheet products |
| [4. Spreadsheet Rows Become Browser Tasks](./docs/demos/demo-4-replay-workflow.md) | WebGPT reads addresses from a spreadsheet, researches them on Philadelphia's property site, and writes results back | Shows a true cross-surface workflow: spreadsheet to browser, browser back to spreadsheet |
| [5. WebGPT Reads Dotloop PDFs](./docs/demos/demo-5-dotloop-pdf-vision.md) | WebGPT reads rendered Dotloop PDF pages with vision, maps labels to real editable overlay boxes, and fills the correct fields | WebGPT can understand PDF-like document pages without guessing at visual blanks |
| [6. WebGPT Drafts Job Applications With Guardrails](./docs/demos/demo-6-job-application-drafting.md) | WebGPT reads an uploaded resume and drafts Ashby and Greenhouse applications, while resume upload and final submit stay blocked | Repetitive fields get faster, but irreversible actions stay human-controlled |
| [7. WebGPT Runs In A Browserbase Cloud Browser](./docs/demos/demo-7-cloud-browser-runtime.md) | The same runtime that powers the Chrome extension runs a real-website task inside a Browserbase cloud browser from the CLI | The browser is swappable while the planner loop stays the same, enabling real-website bench tests |

All seven demo writeups live under `docs/demos/`.

## Why WebGPT?

Web automation agents are easiest to iterate on when the browser runtime and planner backend have a crisp boundary. WebGPT keeps that boundary explicit.

- **Browser-native execution**: runs in real browsers, including a Chrome extension host and a Browserbase cloud-browser host.
- **Backend-agnostic planning**: use the hosted WebGPT planner or point a runtime host at any backend that speaks the documented command contract.
- **Structured state**: extracts frames, controls, labels, scroll containers, URLs, titles, site-adapter hints, and runtime-specific state for planner use.
- **Connector-enabled adapters**: lets selected site adapters expose bounded page tools, such as multi-step select filling or document-field completion, without turning the site into a separate runtime.
- **WebMCP semantic tools**: discovers website-owned tools per frame, routes exact bounded arguments to a revalidated live handle, and verifies the result from fresh state.
- **Runtime surfaces**: can route non-DOM products such as Google Sheets and Microsoft Excel through dedicated runtime clients while preserving the same planner loop.
- **Human-in-the-loop recovery**: supports planner pauses, human hints, success confirmation, and rejected-success resume flows.
- **Navigation-aware loops**: detects likely navigation, waits for the new document, and resumes with fresh state.
- **OpenAPI contract**: the default HTTP planner API is documented in `docs/planner-http-api.openapi.yaml`.

## What Makes WebGPT Different?

Most browser agents combine planning, browser execution, and app-specific logic into one loop. WebGPT separates those concerns.

### Runtime hosts, not planner lock-in

Runtime hosts are responsible for browser state extraction, action execution, navigation handling, host-specific UX, runtime auth, and human confirmation.

The planner backend is swappable as long as it speaks the documented HTTP contract.

### Structured state over raw screenshots

WebGPT extracts structured browser state: URLs, frames, visible text, controls, labels, scroll containers, and adapter-provided hints.

This gives planner backends a cleaner interface than raw DOM dumps or screenshot-only reasoning.

### Site adapters for reliability

Site adapters add domain-specific state for websites where generic DOM extraction is not enough.

Most adapters are state-only: they enrich controls, groups, and planner hints so the backend can return normal browser actions. Some adapters are connector-enabled: they also expose narrowly scoped DOM-backed tools through `provideTools()` and local content-script executors. Connector tools are for operations where one planner action should reuse the adapter's page model to perform a bounded multi-step page interaction, such as committing a custom select value or filling real editable document overlay fields.

An adapter may also declare a static `provides` map from stable semantic
capability IDs to its private operation names. This map is local routing
metadata for a workflow-aware trusted host after that adapter has matched the
page. It does not participate in adapter selection and is not copied into
planner-visible state or `connectorTools`; the existing extension and
Browserbase flows continue to use `match()`, `enhanceState()`, and
`provideTools()` as before.

### Website-native semantic tools with WebMCP

When the active browser exposes WebMCP, WebGPT discovers website-owned semantic tools alongside DOM state. The backend gives each tool a private frame/origin/schema route, the page runtime revalidates the live handle before execution, and only the exact nested tool arguments reach the website. Starting a run authorizes planner-selected DOM, connector, and WebMCP actions that remain within the user goal. Mutations are not considered verified until fresh state shows an effect.

WebMCP stays inside `browser_dom`, is distinct from WebGPT connector tools, and is deliberately excluded from replay. See [WebMCP integration](./docs/webmcp.md).

### Runtime adapters for non-DOM surfaces

Some apps are better controlled through APIs or app-specific state models instead of DOM clicks.

WebGPT's runtime surfaces are designed for products like Google Sheets, Microsoft Excel, and other structured workspaces.

Use a runtime when the durable state lives outside the DOM and the extension should execute API-like commands. Use a connector-enabled site adapter when the workflow is still a browser page, but the page needs a local helper to perform a reliable DOM-backed operation.

### Replayable workflows

WebGPT is designed to turn successful browser runs into reusable execution patterns, so workflows can be repeated across multiple inputs instead of starting from scratch every time.

## How It Works

```text
User goal or CLI goal
  -> runtime host
  -> controller-core
  -> page/runtime state extraction
  -> planner backend
  -> frontend command
  -> host runtime executor
  -> post-action state extraction
  -> next planner turn
```

The shared runtime packages are:

```text
@webgpt-mundhada/page-runtime          In-page extractor, runner, WebMCP bridge, site adapters, connector tools
@webgpt/controller-core       Host-agnostic planner command loop
@webgpt-mundhada/planner-http-adapter  Default HTTP contract for compatible planner backends
```

The current hosts are:

```text
@webgpt/extension-host        Chrome extension, sidepanel, Chrome APIs, Sheets/Excel runtimes
@webgpt/browserbase-host      Local Node CLI/API host for Browserbase cloud browsers
```

For a deeper architecture map, see [Runtime Hosts](./docs/architecture/runtime-hosts.md).
External Node hosts can also integrity-check and compose only selected adapter
artifacts through `@webgpt-mundhada/page-runtime/node`; see
[Page-runtime packaging](./docs/architecture/page-runtime-packaging.md).

Backends do not need to know how to click DOM nodes or call browser APIs directly. They return high-level commands such as:

- `extract_state`
- `run_actions`
- `run_google_sheets_commands`
- `run_microsoft_excel_commands`
- `wait_for_navigation`
- `ask_human`
- `done`
- `run_replay_batch`

The active host owns browser execution, runtime auth, runtime API calls, and lifecycle details.

## Quick Start

### 1. Build the Extension

```bash
npm install
npm run build
```

The loadable extension is generated into `apps/extension-host/dist-extension/`.

### 2. Load the Chrome Extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select `apps/extension-host/dist-extension`.

### Package for Sharing

```bash
npm run package:extension
```

This rebuilds the extension and writes a lean loadable extension zip using the
manifest version, for example `../webgpt-extension-frontend-v1.0.2.zip`.
To choose a different output path:

```bash
npm run package:extension -- --output ../webgpt-extension-frontend-store.zip
```

Run `npm run smoke:extension` after building to verify the generated extension has the expected manifest, service worker, sidepanel assets, and content scripts.

#### Private ZIP for hosted Chrome

To share a registry between two Chrome installs, package both from the same ZIP:

```bash
npm run package:extension -- --shared-registry /path/to/private/registry-namespace \
  --output /path/to/webgpt-hosted-chrome.zip
```

Packaging creates the namespace file on the first run. Keep it private and reuse
it for future ZIP builds to retain access to the same registry. Each recipient
extracts the ZIP and selects the folder containing `manifest.json` with
**Load unpacked** in `chrome://extensions`. No WebGPT account or API key entry
is needed. Chrome's standard Developer mode and site-access controls apply.

The extension checks for published adapter metadata on install and browser
startup. When a browser chat starts, it resolves compatible adapters for the
current page and validates them before loading them. A new adapter becomes
available to copies of the ZIP after Chrome verifies its exact source in a
fresh tab and the backend publishes it. This flow requires the hosted Chrome
configuration on the planner service.

### Local Chrome Bench

For the loopback bench on port 3000, an optional, Git-ignored
`apps/extension-host/.local-bench-config.json` supplies `baseUrl` as
`http://localhost:3000` and `token` as the local backend's 64-character hex
credential. The unpacked build uses them by default. To package that private
bench build, use `npm run package:extension -- --local-bench --output
apps/extension-host/Chrome_extension_dist.zip`. The standard packaging
command omits the credential.

### 3. Choose a Backend

Open the WebGPT sidepanel and use the Backend card to choose a compatible planner backend.

WebGPT defaults to the hosted planner:

```text
https://webgpt-backend-production.up.railway.app
```

Common options:

```text
https://webgpt-backend-production.up.railway.app
http://localhost:3000
http://localhost:8787
```

Use `http://localhost:8787` with the included simple backend.

## Browserbase Cloud Host

WebGPT also has a local Browserbase host in `apps/browserbase-host/`.

This is not a second planner and it does not use Browserbase Agents, Stagehand, or Director. Browserbase provides the cloud browser. WebGPT still owns the page-runtime scripts, state extraction, action runner, connector tools, controller loop, replay flow, and planner backend contract.

The default `classic` mode:

1. creates a Browserbase session with `BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID`
2. connects to the cloud browser with Playwright CDP
3. opens the requested URL
4. injects the same `@webgpt-mundhada/page-runtime` scripts used by the extension
5. calls the same planner backend through `@webgpt-mundhada/planner-http-adapter`
6. executes planner commands through `@webgpt/controller-core`
7. prints a Browserbase Live View URL, planner run ID, final result, and local JSONL event log

Dry-run the CLI wiring without spending Browserbase time:

```bash
npm run smoke:cloud
```

Run the eProcure bench against a running planner backend:

```bash
export BROWSERBASE_API_KEY=your_browserbase_key
export BROWSERBASE_PROJECT_ID=your_browserbase_project_id
npm run cloud:run -- --eprocure --backend http://localhost:3000
```

`--eprocure` expands to:

```text
https://eprocure.gov.in/eprocure/app?page=FrontEndLatestActiveTendersOrgwise&service=page&org=
```

with the default goal:

```text
Extract today's active tenders and return title, reference number, closing date, and bid opening date.
```

Run an arbitrary public page goal:

```bash
npm run cloud:run -- \
  --url "https://example.com" \
  --goal "Summarize the visible page state" \
  --backend http://localhost:3000
```

WebMCP read and mutation tools use the same run-start consent boundary as DOM and connector actions. Browserbase support depends on its remote Chrome environment exposing the WebMCP browser API.

The CLI prints the Browserbase session ID, Live View URL when Browserbase returns one, planner run ID, status, final result, and a local JSONL event log path under `.webgpt-cloud-runs/`.

Browserbase host v1 supports public browser DOM runs, page-runtime site adapters, connector tools, replay batches where possible, ask-human pauses, and planner done/success results. It does not yet include scheduled routines, Browserbase Context auth persistence, email summaries, Google Sheets runtime commands, or Microsoft Excel runtime commands.

Because it runs from a CLI, the Browserbase host also acts as a browser-agent bench harness. Codex can run a real website task, inspect `.webgpt-cloud-runs/*.jsonl` plus backend artifacts, and help improve page-runtime or planner behavior without manually reloading the Chrome extension.

### Local Codex on an existing Browserbase page

`--planner codex` runs WebGPT's local Codex conversation in the terminal and
uses your existing Browserbase page for inspection and adapter execution.
Build the Chrome extension with `npm run build` to supply the verified page
runtime. Start the planner backend with `PLANNER_CONTEXT_API_TOKEN` and make
the same token, `BROWSERBASE_CONNECT_URL`, and `OPENAI_API_KEY` available to the
CLI through the environment or an ignored `.env.local`. Use Codex CLI `0.133.0`
and, for minting, Node `>=24.21.0 <25`. Set `WEBGPT_CODEX_PLANNER_ROOT` if the
planner-server checkout is outside the default sibling `webgpt-backend`
checkout. Treat the Browserbase WebSocket URL as a credential.

Open the page in Browserbase before running the command. Use its exact HTTPS
URL and keep one matching tab open.

```bash
npm run cloud:run -- --planner codex \
  --url 'https://practicesoftwaretesting.com/' \
  --goal 'Read the five visible product cards at the top of the page.' \
  --backend http://localhost:3000
```

Type follow-ups or answers to Codex questions in the terminal. This host
supports read-only tools in the bound document. After the turn completes,
prepare another page at the same URL and type `:new` to bind that document in a
fresh chat. Type `:quit` or press Ctrl+C to close the chat and disconnect.
The CLI prints each chat's timeline path under
`.webgpt-cloud-runs/browserbase-codex/` by default, or under
`browserbase-codex` in `--logs-dir`. With a loopback planner, the backend's
registry stores adapter source, approval receipts, and reusable verification
checks. The CLI mounts matching approved adapters before the turn, then Codex
reads the live page on its first observation.

Start the backend from its planner-server directory. If you set
`WEBGPT_ARTIFACTS_DIR`, use the same absolute path for the backend and CLI.
To reuse a registry from an earlier CLI run, point both processes at that
run's `browserbase-codex` directory. With a hosted projection backend the
CLI keeps its existing local registry in the logs directory.

For the Toolshop comparison, prepare **Pliers** sorted **Price (Low - High)**
before asking each host to mint `toolshop_read_top_five`. Check the first five
names and prices against the page and accept the passing same-tab candidate.
Prepare a fresh document with **Hand Tools** and the same sort before the next
chat. Ask Codex to invoke the saved tool once and compare the returned rows
with the live page. Start with empty Chrome and Browserbase registry profiles.
Keep each reviewed source, SHA-256, and mint and reuse
timelines. A `--dry-run` checks the CLI arguments without connecting.

## WebGPT Cloud Service

`apps/webgpt-cloud-service` is the hosted run API and routine scheduler. It wraps the Browserbase host with durable SQLite state, progress polling, routines, and optional email notifications.

The built-in `ipo_gmp_daily` routine is deterministic-first: it reads InvestorGain's JSON report endpoint for Mainboard IPOs, keeps only open rows with subscription over `10x` and GMP at least `50%`, and only falls back to a Browserbase WebGPT run if that API path fails.

Start the service from the repo root:

```bash
npm run cloud:service
```

Create an async one-off run:

```bash
curl -X POST http://127.0.0.1:3100/cloud-runs \
  -H "content-type: application/json" \
  -d '{
    "url": "https://www.investorgain.com/report/ipo-gmp-live/331/all/",
    "goal": "Filter IPOs by open and then extract the subscription and GMP",
    "mode": "webgpt",
    "execution": "browserbase"
  }'
```

Poll a run:

```bash
curl http://127.0.0.1:3100/cloud-runs/<cloud_run_id>
```

The default response includes compact progress events, status, Browserbase URLs, summary, and `finalResult`. Raw planner/debug event payloads stay stored in SQLite and are available only when explicitly requested:

```bash
curl "http://127.0.0.1:3100/cloud-runs/<cloud_run_id>?events=full"
curl "http://127.0.0.1:3100/cloud-runs/<cloud_run_id>?events=none"
curl "http://127.0.0.1:3100/cloud-runs/<cloud_run_id>?eventLimit=5"
```

For a local fresh-start dry run:

```bash
npm run cloud:cleanup
```

To actually wipe local cloud DB/logs, Browserbase JSONL logs, and planner artifacts:

```bash
npm run cloud:cleanup -- --yes
```

## Run the Simple Backend

The simple backend is a tiny dependency-free server for testing the frontend contract. It does not plan or call an LLM; it returns one hardcoded action batch so you can verify the browser runtime.

```bash
cd examples/simple-backend
npm start
```

It listens on:

```text
http://127.0.0.1:8787
```

Configure the demo action:

```bash
WEBGPT_SIMPLE_TARGET_ID=el_45 \
WEBGPT_SIMPLE_FILL_TEXT="example search text" \
WEBGPT_SIMPLE_DELAY_MS=1000 \
PORT=8787 \
npm start
```

## Planner HTTP API

The default HTTP adapter is documented in:

- [Planner adapter contract](./docs/planner-adapter-contract.md)
- [OpenAPI spec](./docs/planner-http-api.openapi.yaml)

The most important loop is:

1. `POST /runs/start-command` starts a run and returns the first command.
2. `POST /runs/{runId}/command-result` sends browser-side progress and receives the next command.
3. `POST /runs/{runId}/provide-hint` records human guidance and resumes the normal extraction loop.
4. `POST /runs/{runId}/confirm-success` or `POST /runs/{runId}/reject-success` handles final user confirmation.

The current local planner server's separate authenticated
`POST /planner-context/prepare` route prepares one bounded, value-free planner
input without creating a run, writing an artifact, or calling an LLM/VLM. It
requires the exact
`webgpt.planner-context.v1` request, `options.externalPlanner: true`, and a
route-specific bearer. See the OpenAPI document and the
[`@webgpt-mundhada/planner-http-adapter` README](./packages/planner-http-adapter/README.md)
for its schema, stable errors, and client behavior.

Command-result requests are discriminated by `type`, including:

- `state_extracted`
- `actions_executed`
- `google_sheets_commands_executed`
- `microsoft_excel_commands_executed`
- `navigation_detected`
- `navigation_completed`
- `replay_preflight_requested`
- `replay_batch_executed`

Command responses use the standard envelope:

```json
{
  "ok": true,
  "runId": "run_123",
  "run": {
    "runId": "run_123",
    "step": 2,
    "finalResult": null
  },
  "command": {
    "type": "run_actions",
    "step": 2,
    "actions": []
  },
  "extractedData": null
}
```

## Project Layout

```text
packages/page-runtime/       In-page extractor, runner, connector tools, and site adapters
packages/controller-core/    Planner command loop and host-agnostic controller ports
packages/planner-http-adapter/ Shared default WebGPT planner HTTP adapter
apps/extension-host/         Chrome extension host, service worker, sidepanel, icons, Chrome adapters
apps/browserbase-host/       Local Browserbase cloud-browser host and CLI bench runner
docs/                        Planner contracts, OpenAPI spec, adapter docs
examples/                    Minimal compatible backend examples
scripts/                     Build, smoke, and packaging scripts
```

## Site Adapters

Site adapters enrich extracted state for specific websites. State-only adapters only describe the page. Connector-enabled adapters can additionally expose bounded page tools that the planner calls through `run_actions`; those tools execute in the content script and reuse the same DOM detection logic as the adapter.

Application adapters expose live field identity, option text, upload and submit targets, and post-action verification. Their fill tools accept exact caller-provided values keyed by those live fields and leave omitted fields unchanged. Profile binding, work-authorization and EEOC decisions, answer synthesis, and workflow sequencing belong to the calling skill or host, not `@webgpt-mundhada/page-runtime`.

When a workflow-aware host needs semantic routing, the adapter itself may map a
bounded capability such as `application.read` to an adapter-private operation
through `provides`. Capabilities describe what the active adapter can do; they
do not select the adapter or grant permission to perform the operation.

Use site adapters when generic DOM extraction needs domain context, stable target mapping, planner hints, or a small DOM-backed connector tool. Do not use them for API-backed products whose useful state is not reliably represented in the DOM.

Start here:

- [Site adapter authoring guide](./packages/page-runtime/docs/site-adapter-authoring.md)

Examples:

```text
packages/page-runtime/src/content-scripts/adapters/canvasQuiz.js
packages/page-runtime/src/content-scripts/adapters/greenhouse.js
packages/page-runtime/src/content-scripts/adapters/dotloop.js
```

## Runtime Surfaces

Runtime surfaces are a sibling extension point to site adapters. Use them when a product is better controlled through a durable API or browser capability than through generic DOM clicks.

The first non-DOM runtimes are Google Sheets and Microsoft Excel:

```text
apps/extension-host/src/background/runtime/googleSheets.js
apps/extension-host/src/background/runtime/microsoftExcel.js
```

Google Sheets detects Sheets tabs, requests Sheets access through Chrome identity, extracts spreadsheet state, executes curated Sheets API commands, and routes Sheets replay steps through the same controller loop.

Microsoft Excel detects Excel workbooks opened in Microsoft 365 / SharePoint, requests Microsoft Graph access through Chrome identity and PKCE, resolves the workbook to a Graph drive item, extracts workbook state, executes curated Excel commands, and routes Excel replay steps through the same controller loop.

Start here:

- [Runtime authoring guide](./docs/runtime-authoring.md)
- [WebMCP integration](./docs/webmcp.md)
- [Google Sheets surface v0](./docs/surfaces/google-sheets-v0.md)
- [Microsoft Excel surface v0](./docs/surfaces/microsoft-excel-v0.md)

## Development Commands

Frontend workspace:

```bash
npm install
npm run build
npm run smoke:extension
npm run smoke:cloud
npm test
```

Browserbase cloud bench:

```bash
npm run cloud:run -- --eprocure --backend http://localhost:3000
```

Sidepanel lint:

```bash
cd apps/extension-host/sidepanel-app
npm run lint
```

Simple backend:

```bash
cd examples/simple-backend
npm start
```

Validate the OpenAPI YAML quickly:

```bash
ruby -e 'require "yaml"; YAML.load_file("docs/planner-http-api.openapi.yaml"); puts "YAML OK"'
```

## Design Principles

- Keep the browser controller backend-agnostic.
- Keep planner-specific routes and compatibility inside adapters.
- Prefer structured page/runtime state over screenshots or raw HTML dumps.
- Keep content scripts and runtimes responsible for execution, not planning.
- Use the OpenAPI contract as the source of truth for compatible HTTP backends.
- Make human intervention explicit: hints, pauses, confirmations, and resume flows should be visible in the session history.

## Security

WebGPT executes actions in the active browser tab, so changes to extraction, target resolution, or action execution should be reviewed carefully.

Please read:

- [Security notes](./SECURITY.md)
- [Contributing guide](./CONTRIBUTING.md)

## Acknowledgments

WebGPT is built in the same open-source browser-agent ecosystem as projects like [Nanobrowser](https://github.com/nanobrowser/nanobrowser) and [Browser Use](https://github.com/browser-use/browser-use). Those projects are useful references for README structure, demo-first communication, and practical browser automation workflows.

## License

See [LICENSE](./LICENSE).
