# WebGPT Chrome permissions

The [Manifest V3 extension](apps/extension-host/src/manifest.json) uses the following permissions.

| Permission | Use |
| --- | --- |
| `sidePanel` | Show profile pairing, chat, activity, questions and session controls. |
| `storage` | Save a random profile ID and scoped credential locally, and store group IDs for worker recovery in session storage. |
| `tabs` | List eligible signed-in pages for the local picker and track shared tabs. |
| `tabGroups` | Create, style and monitor groups so users can grant and revoke access by dragging tabs. |
| `debugger` | Send CDP commands to selected tabs and their frames or workers. |
| `alarms` | Restore the control connection after the service worker sleeps. |

There are no content scripts, host permissions or externally connectable pages. The worker opens one control WebSocket and one approved relay per client. Dev and QA use loopback. Hosted builds use secure WebSockets pinned to the single host shown during pairing and tab selection. A client can read page contents and interact with an existing signed-in account. Browser inspection and screenshots can include sensitive information. Review [security guidance](SECURITY.md) before testing.

The existing control connection carries limited session diagnostics for picker, tab, debugger and connection events. The panel writes a run ID to the clipboard only when the user clicks **Copy**. The ID remains selectable if Chrome blocks that write. No persistent clipboard permission is requested.
