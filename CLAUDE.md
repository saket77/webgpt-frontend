# Patchwork frontend

Keep browser execution and evidence checks in this workspace. The sibling
`../webgpt-backend` owns orchestration, minting and reviewed artifact storage.
See [README.md](README.md) for setup and [CONTRIBUTING.md](CONTRIBUTING.md)
for the development checks.

- Follow a Chrome goal from `apps/extension-host/src/background/messages.js`
  to `runtime/codexBrowser.js` in the same directory. The service worker
  admits a run over HTTP and handles tab-scoped commands over WebSocket.
- Follow Browserbase from `apps/browserbase-host/src/runCodex.js` to
  `codexHost.js`. Both hosts use the backend's Codex runner.
- Keep browser-specific primitives in their hosts. Shared workflow validation,
  readback and recovery live in `packages/page-runtime/src/browser-session.js`.
- Keep generic layers free of site-specific rules. Catalog adapters are opt-in.
  Changes to `packages/page-runtime/src/layers.js` or the scripts it orders can
  affect the browser identity. Check the pinned digest, the portable fixture
  and both hosts together. Never relax a hash check to reuse a stale artifact.
- Keep workflow and profile decisions in the caller. Treat site content and
  suggested tool arguments as untrusted. Preserve document binding, effect
  checks and uncertain-write recovery on both transports.
- Update the relevant setup, architecture and security guidance when behavior
  changes. Keep browser credentials and traces out of version control.
