# `@webgpt-mundhada/page-runtime`

## Reviewed tools

Chrome and Browserbase share the browser session, host-stage interpreter and
CDP driver. A reviewed tool includes source and a manifest with its scope,
input schema, stages, effects and checks. The host verifies the exact artifact
and document before invoking it, then reads the declared effects independently.

A new tool exports an async `runStage({ page, input, workflow })` function.
The host interprets a limited JavaScript subset with declared page operations.
See [host-stage.js](src/host-stage.js) and [the staged tests](test/host-stage.test.mjs).
A blocked write requires recovery or new evidence before another dispatch.

The Chrome and Browserbase identity is derived from the ordered generic
prelude and tail in [layers.js](src/layers.js). It contains no preselected
site scripts. The version and source digest are part of the approval boundary.
An older artifact with a different runtime identity needs a new review.

## Optional page-local adapters

The Node API also exports separately selectable page adapters and an optional
WebMCP layer. The package contains their source and integrity-checked assets.
Consumers choose adapters by ID. The shared registry loads before selected
adapters, followed by extraction and execution. Read the
[adapter guide](docs/site-adapter-authoring.md) for compatibility details.

An adapter may optionally self-declare `provides`, a static map whose keys are
semantic capability IDs and whose values are adapter-private operation names:

```js
registry.register({
  id: "example.application",
  priority: 50,
  provides: {
    "application.read": "example_read_application",
    "application.fill": "example_fill_application",
  },
  match,
  enhanceState,
});
```

Capability IDs are lowercase namespaced identifiers no longer than 128
characters; each segment begins with a letter and may contain digits or
hyphens. One adapter may declare at most 32. Private operation names are
lowercase identifiers containing letters, digits, or underscores and are also
limited to 128 characters. Registration validates and freezes the map.

The in-page registry exposes `getAdapterProvides(id)` as trusted-host plumbing.
A host reads it only after page-local matching has confirmed that the adapter is
active, and receives a defensive frozen copy. `provides` is not part of the
package catalog, does not influence host candidate selection or `match()`, and
is never added to extracted state or planner-visible connector schemas. Hosts
that do not consume this metadata—including the existing extension and
Browserbase flows—retain their established matching, planning, and execution
behavior.

## Build, verify, and pack

From the workspace root:

```sh
npm run build:page-runtime
npm run test:page-runtime
npm run test:page-runtime:tarball
npm run pack:page-runtime
```

Generated `dist/` files and `.tgz` archives are not committed. The tarball test
installs the archive in a clean temporary consumer and exercises both a generic
zero-adapter runtime and a multi-adapter runtime.

## Node host API

```js
import { PAGE_RUNTIME_ABI } from "@webgpt-mundhada/page-runtime/catalog";
import { readPageRuntime } from "@webgpt-mundhada/page-runtime/node";

const runtime = await readPageRuntime({
  adapterIds: [
    "greenhouse.application",
    "ashby.application",
  ],
  expectedRuntimeAbi: PAGE_RUNTIME_ABI,
  includeWebMcp: false,
});
```

The current runtime ABI is `webgpt-page-runtime-iife-v1`.

### Generic action contract

`GENERIC_ACTION_CONTRACT` from the `/node` export is a deeply frozen, JSON-safe
contract with schema version `webgpt.generic-actions.v1`, `actions` descriptors
(`name`, `description`, `parameters`) and `executionGuidance`. Hosts use it to
advertise and validate the local runner's `click`, `fill`, `press`, `scroll`,
`wait`, `goto` and `extract` actions through one batch entrypoint:

```js
await session.runActions({
  observationId: observation.observationId,
  description: "Set the known destination before searching",
  actions: [{ type: "fill", targetId: "el_1", value: "Paris" }],
});
```

The host supplies the driver that runs these page actions. The
`@webgpt-mundhada/page-runtime/browser-session` export sequences browser
operations, binds observations to the live document, and verifies reviewed named
tools before optional projection. Legacy actions retain their observation IDs.
The host adds `{ type: name }` to the action parameters when constructing an
action. Set `description` on the action batch.

Batch only actions whose targets and inputs are already known. A navigation or
newly revealed dependency requires a fresh observation before the next batch.
Use `fill` for a native `<select>` option value or label. Custom comboboxes may
need fill, fresh observation and an option click to commit the selection.

Native selects expose `multiple` and a complete `options` catalog containing
exact `label`/`value`, `selected`, effective `disabled` and `groupLabel` facts.
The catalog is not subject to the legacy selected-value summary cap. Hosts must
apply their normal model-facing safety projection to it.

This contract does not advertise horizontal scroll, back navigation or frame
routing. The legacy `extract.context` and `extract.frameId` fields remain
available as extraction provenance; they do not select an execution frame.

`listPageRuntimeAdapters()` from the catalog subpath returns a defensive,
deeply frozen snapshot for candidate selection.

`readPageRuntime()` verifies the release manifest and every selected artifact
before returning source. Its result is
`{ runtimeAbi, releaseVersion, adapters, layers, compositionHash }`, where
`layers` contains `prelude`, canonical `adapters`, and `tail`. Optional WebMCP
source is verified separately and prepended to `layers.prelude`. Passing no
adapter IDs returns the generic extractor and runner. `matchHints` are
serializable candidate-selection hints only; the adapter's runtime `match()`
remains authoritative after loading.

An external host needs only the installed package. It must not read files from
the `webgpt-frontend` checkout or assemble content-script paths itself.

This package does not own workflows, profile data, planning, history, protected
action confirmation, or privileged host capabilities such as local file access.
