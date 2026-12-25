# Contributing to Patchwork

| Area | Entry point |
| --- | --- |
| Chrome side panel | [React app](apps/extension-host/sidepanel-app/src/App.tsx) |
| Chrome admission, debugger and socket | [Chrome host](apps/extension-host/src/background/runtime/codexBrowser.js) |
| Chrome verification and reviewed tool execution | [Page runtime](apps/extension-host/src/background/runtime/codexPageRuntime.js) |
| Browserbase terminal and runner | [Codex host entry](apps/browserbase-host/src/runCodex.js) |
| Browserbase document binding and reviewed tools | [CDP host](apps/browserbase-host/src/codexHost.js) and [page tools](apps/browserbase-host/src/pageTools.js) |
| Shared workflow, proof and recovery | [Browser session](packages/page-runtime/src/browser-session.js) |
| Optional async Browserbase service | [Cloud service](apps/webgpt-cloud-service/README.md) |

Keep the transport responsible for attaching to the correct page, detecting
document changes and returning receipts. The [shared package](packages/page-runtime/README.md)
checks reviewed tools and evidence. Keep site-specific decisions out of host
and planner code. The package also supports [optional page adapters](packages/page-runtime/docs/site-adapter-authoring.md).

## Local checks

Use Node 24 and run the following from the workspace root.

```sh
npm ci
npm run build
npm run smoke:extension
npm run smoke:cloud
npm test
```

The extension smoke check inspects the generated unpacked extension. The
cloud smoke check validates CLI arguments without opening a browser session.
For package changes run `npm run test:page-runtime:tarball` to install and
load the package in a clean temporary consumer.

To exercise Chrome against synthetic pages, build the extension and use a
local Chromium executable that supports unpacked extensions. The Browserbase
host test also needs the sibling backend and its dependencies.

```sh
WEBGPT_TEST_EXTENSION_CHROMIUM=1 \
WEBGPT_TEST_CHROMIUM_EXECUTABLE="$CHROMIUM_EXECUTABLE_PATH" \
node --test test/codexExtensionChromium.test.mjs test/reviewedPortableBrowser.test.mjs apps/browserbase-host/test/patchwork.test.mjs
```

These tests use temporary browser profiles, an intercepted fixture and local
loopback servers. A live Browserbase run requires separate provider access.
