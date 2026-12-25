# Patchwork development extension

The [manifest](apps/extension-host/src/manifest.json) declares a Manifest V3
service worker and a user-opened side panel. The unpacked development build
uses these permissions.

| Permission | Purpose |
| --- | --- |
| `sidePanel` | Display chat, activity, human prompts, Stop and New chat. |
| `storage` | Persist tab sessions in session storage and a profile ID and loopback backend setting in local storage. |
| `tabs` | Identify the selected tab and manage verification tabs. |
| `webNavigation` | Check frame and document identities across navigation. |
| `debugger` | Attach to the selected browser target for scoped CDP inspection, actions and verification. |

Host permissions cover HTTP on localhost and 127.0.0.1. The extension sends
the user's request, the selected page URL and binding, and runtime identity
to the backend. The loopback socket carries chat, browser commands and
receipts. Explicit inspection can include page text and screenshots.
Reviewed site tools are loaded on demand. The manifest has no static
content scripts. See [SECURITY.md](SECURITY.md) before testing on private pages.
