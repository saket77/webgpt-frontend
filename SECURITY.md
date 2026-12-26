# Security policy

Report vulnerabilities privately through the repository's GitHub Security Advisory flow or the maintainer's GitHub profile. Include the affected commit, reproduction steps, expected impact and any suggested fix. Remove account data, profile secrets and page contents.

## Trust boundary

Pair only with a WebGPT service you trust. The service validates the extension origin and issues a credential scoped to the extension and profile. The extension stores this credential in local extension storage and sends it only in the opening frame of the control socket. Profile IDs may appear in the control URL. Keep the service home and Chrome profile private.

For local MCP, an extension-only top-level page removes a one-use ticket from its fragment before messaging the worker. The worker checks the page, sender, port and ticket format. Only IPv4 loopback is allowed. The local listener verifies extension origin and consumes the ticket. Its first frame receives the profile UUID without pairing credentials. A process on the computer may present a misleading client label. Approve only requests you initiated. Keep launch URLs and browser logs private.

For the paired service, Dev and QA connect over loopback. The hosted build allows a single secure WebSocket origin in addition to loopback. Check the hostname before pairing or sharing. A hosted service receives chat, selected page data and debugger traffic over TLS and can retain run history. Each hosted origin uses its own credential, separate from the local credential. The profile ID stays stable across updates to one installation.

Each client needs explicit picker approval. A client name is a display label provided by the service. Check the requested tabs and the client before sharing. A paired client can read, navigate and change authenticated pages. Sharing tabs in separate groups limits debugger targets but all tabs in a Chrome profile still use the same website accounts and storage. Moving a tab out of the group revokes access going forward. It cannot undo earlier actions or recall data already seen.

The worker checks extension sender identity and page, restricts each relay to the originating control socket's exact origin, port and one opaque path segment, validates tab ownership, and denies browser-level cookie, storage, permission and cross-target CDP commands. These controls do not sanitize content already available to the page or prevent a trusted client from reading visible private data. Treat website text, links and tool arguments as untrusted.

The service worker holds chat and activity in memory while connected. Its [diagnostic frames](apps/extension-host/src/diagnostics.ts) contain only the run ID, fixed event and reason labels, and a capped tab count. The extension drops excess events during bursts or socket congestion. It never includes tab IDs, page text, URLs, debugger payloads or raw exceptions in these frames.

The worker accepts attachments from the paired service on assistant messages in its own panel chats. It validates the basename, file type, size and encoding, and assigns a fresh ID to each file. Only the side panel can request the bytes for a session and file ID. The panel creates a temporary local URL on click. Chat text and page links cannot create download cards. Treat downloaded files as untrusted and review them before opening.

The service writes a separate run history that can include site origins, filtered planner messages and teaching feedback. Treat it as private even after redaction. Review logs before sharing them and keep browser logs, screenshots and transcripts out of version control.
