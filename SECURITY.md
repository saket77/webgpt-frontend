# Security Policy

## Reporting A Vulnerability

Please do not open a public issue for security-sensitive reports.

Use GitHub's private vulnerability reporting or Security Advisory flow for this repository. If that is unavailable, contact the maintainer through the GitHub profile listed on the repository.

Include:

- affected version or commit
- reproduction steps
- expected impact
- any suggested fix

## Scope

The Chrome extension, Browserbase host, shared page runtime and optional
cloud queue process browser data. Opening the side panel does not grant a
remote planner direct access to all tabs. A run starts on a selected HTTP or
HTTPS document. Keep the loopback backend and any client with debugger
access trusted. Browser inspection, screenshots and command receipts can
contain authenticated page contents.

The extension checks the side-panel sender, validates the backend URL and
restricts CDP methods and events. Navigation invalidates document bindings.
Keep checks for origin, runtime identity, reviewed source, stage permissions
and write recovery intact. An ambiguous write needs readback before retry.

## Browserbase credentials and logs

The interactive CLI uses `BROWSERBASE_CONNECT_URL` for an existing session.
One-turn cloud runs can create a session using `BROWSERBASE_API_KEY` and
`BROWSERBASE_PROJECT_ID`. Keep all three in a private environment or ignored
local file. Use a strong admin token for the [cloud service](apps/webgpt-cloud-service/README.md).
Keep the SQLite database, notification credentials and email contents private.

Browserbase Live View URLs can expose active browser activity for the current session. Treat them as sensitive debugging links.

Cloud run logs under `.webgpt-cloud-runs/` may contain URLs, task goals, page-derived facts, planner summaries, or extracted business data. The directory is ignored by Git, but logs should still be handled as user/workflow data.

## Optional WebMCP layer

The package can include a website-owned WebMCP layer when explicitly
requested. Treat schemas, annotations, arguments and results as untrusted
page data. The layer checks the live page handle, origin and schema before
dispatch. A page declaration cannot grant permission to take an action.

## Privileged Adapter Operations

An adapter's optional `provides` map is capability metadata, not authority. It
must contain only bounded semantic capability IDs and adapter-private operation
names—never selectors, authorization tokens, local paths, user values, or
workflow policy. The map is kept out of extracted state and planner-visible
connector schemas.

A workflow-aware trusted host must select the adapter from URL evidence, inject
it, and verify the page-local active match before reading
`getAdapterProvides(id)`. A declared capability must not affect adapter
selection, bypass existing host permission checks, or imply consent for a
protected effect. Hosts that do not consume this metadata retain the existing
Chrome-extension and Browserbase security behavior.

An adapter may describe a host-routed native file upload or a guarded final
submit only when the extracting host explicitly advertises the matching
capability. Model-visible `connectorTools` contain only the function schema;
selectors, verification routes, and one-use authorization tokens remain in the
host-private route map.

For native uploads, the host must validate and authorize the exact local file
and adapter-provided target, intercept `filePath` before CDP/page execution,
and return only sanitized file evidence. For final submission, the adapter owns
the unique page target and fresh required-field checks while the host owns the
exact-destination grant. Generic click and Enter actions must not bypass an
adapter-identified final-submit target.

## Supported Versions

Until the first tagged release, security fixes target the default branch.
