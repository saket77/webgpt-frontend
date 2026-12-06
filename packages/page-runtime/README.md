# `@webgpt-mundhada/page-runtime`

This package is WebGPT's workflow-neutral page execution boundary. It publishes
the shared extractor and runner once, plus one isolated artifact for every site
adapter in the canonical runtime. A host can load zero, one, or several
adapters without adopting a job, procurement, document, or other workflow.

The package keeps four kinds of artifact:

1. optional `assets/webmcp.js`
2. `assets/runtime-prelude.js`
3. zero or more selected `assets/adapters/*.js`
4. `assets/runtime-tail.js`

Adapters are always returned in canonical runtime order, regardless of caller
input. The existing extension and Browserbase hosts continue to use
`PAGE_RUNTIME_SCRIPT_FILES` from the package root for their 30-source aggregate.
The `/node` export supplies the full selective catalog for Node hosts.
`PAGE_RUNTIME_IDENTITY_VERSION` identifies the compatible injected browser
layers. The package release can change independently when those bytes stay the
same.
The extension appends its Chrome-only `content-scripts/agent.js` bridge from an
extension-owned inventory; that bridge is not part of this package.

The archive contains the complete adapter catalog and canonical `src/` tree as
well as the integrity-checked `dist/` artifacts. Selection happens when a host
calls the reader: only the requested adapter layers are returned for injection.
This is selective composition, not a separate package or archive per workflow.

There is no application-runtime or application-layers API. Names such as
`ashby.application` and `greenhouse.application` identify page adapters; job
workflow routing, profile binding, action confirmation, and compatibility tool
aliases belong to consumers outside this package. Application connector tools
accept exact caller-provided values keyed by live fields and leave omitted
fields unchanged; they do not infer answers from profile, work-authorization,
EEOC, résumé, job-description, or workflow policy.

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
    "eprocure.latest_active_tenders",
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
