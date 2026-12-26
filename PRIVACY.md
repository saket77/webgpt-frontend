# WebGPT for Chrome privacy notice

Draft for publisher review. Before publication the operator should identify its contact and confirm the hosted retention and deletion process.

## What you share

WebGPT reads tab titles, addresses and group membership locally to show eligible tabs and manage access. You choose which tabs to share. The connected assistant can read, change and navigate those signed-in pages. It can receive page text, form contents, screenshots and other browser data, including sensitive information. Tabs opened from shared pages or dragged into a shared group may join that session.

## Where information goes

- **Local MCP** connects the extension to a desktop process on this computer. The handshake sends a random Chrome profile identifier. Browser commands and results travel over loopback. The desktop assistant may send them to its model provider. Review that client's policies before sharing. Local browsing does not require a paired WebGPT service.
- **Paired chat** sends the profile identifier and credential to the configured service. Chat messages, selected page data and actions are processed by the service and can be sent to its AI providers. The hosted build uses encrypted connections to the displayed host. The development and QA builds use local services.
- **Optional pilot features** can send library requests, tool definitions, verification evidence and teaching feedback to the hosted service. The service can save capabilities for later reuse. The local process needs separate authorization for these features.
- **Diagnostics** go to the session owner. The extension sends a run ID, limited event and reason labels and a capped tab count. These diagnostic frames omit page contents. They are separate from the actual browser commands and results.

## Storage and control

The extension stores a random profile ID and any pairing credential in local Chrome extension storage. It uses session storage for browser group recovery and keeps active chat state in memory. A desktop process or paired service can retain run logs, outputs, cached artifacts and library records independently.

The paired service can send generated files during a turn or with the final reply. The extension keeps received files in memory while the chat is connected, even if you stop the turn or close the panel. Choosing **Download** saves a copy on your device. Disconnecting or restarting the extension clears the extension’s copies and leaves your downloads in place.

Drag a tab out of a group or use **Sessions → Disconnect** to revoke the assistant's access. Closing the panel alone leaves sessions active. Removing the extension removes its local storage. Disconnecting cannot undo completed actions or erase information already received by an assistant. Review local files under the WebGPT service home and contact your service operator or desktop provider for help with their stored records.
