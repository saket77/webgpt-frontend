# Security policy

Report vulnerabilities privately through the repository's GitHub Security Advisory flow or the maintainer's GitHub profile. Include the affected commit, reproduction steps, expected impact and any suggested fix. Remove account data, profile secrets and page contents.

## Trust boundary

Pair only with a local WebGPT service you trust. The service validates the extension origin and issues a credential scoped to the extension and profile. The Chrome extension stores this credential in local extension storage. It sends the credential only in the opening frame of the fixed loopback control socket. Profile IDs may appear in the control URL. Keep the service home and Chrome profile private.

Each client needs explicit picker approval. A client name is a display label provided by the service. Check the requested tabs and the local client before sharing. A paired client can read, navigate and change authenticated pages. Sharing tabs in separate groups limits debugger targets but all tabs in a Chrome profile still use the same website accounts and storage. Moving a tab out of the group revokes access going forward. It cannot undo earlier actions or recall data already seen.

The worker checks extension sender identity and page, restricts relays to its build's loopback port, validates tab ownership, and denies browser-level cookie, storage, permission and cross-target CDP commands. These controls do not sanitize content already available to the page or prevent a trusted client from reading visible private data. Treat website text, links and tool arguments as untrusted.

The service worker holds chat and activity in memory while connected. Its [diagnostic frames](apps/extension-host/src/diagnostics.ts) contain only the run ID, fixed event and reason labels, and a capped tab count. The extension drops excess events during bursts or socket congestion. It never includes tab IDs, page text, URLs, debugger payloads or raw exceptions in these frames.

The local service writes a separate run history that can include site origins, filtered planner messages and teaching feedback. Treat it as private even after redaction. Review logs before sharing them and keep browser logs, screenshots and transcripts out of version control.
