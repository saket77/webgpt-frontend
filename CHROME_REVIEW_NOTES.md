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

There are no content scripts, host permissions or externally connectable pages. Each local desktop process opens a loopback control connection. The optional paired link uses the host shown during pairing, with TLS for hosted builds and loopback for Dev or QA. Each approved client gets its own relay on its control origin. A client can read page contents and interact with an existing signed-in account. Browser inspection and screenshots can include sensitive information. Review [security guidance](SECURITY.md) before testing.

The existing control connection carries limited session diagnostics for picker, tab, debugger and connection events. The panel writes a run ID to the clipboard only when the user clicks **Copy**. The ID remains selectable if Chrome blocks that write. No persistent clipboard permission is requested.

## Store listing draft

**Title** — WebGPT (Hosted)

**Summary** — Share selected Chrome tabs with a local WebGPT MCP client or a paired WebGPT side-panel planner.

**Single purpose** — Give a browser assistant controlled access to selected Chrome tabs and let the user manage or revoke that access.

**Description** — Work with your existing Chrome tabs from a desktop AI client or WebGPT's side panel. Start a local WebGPT MCP server from your desktop client on macOS. Choose individual tabs, an existing group or a new blank tab. Each session has a colored group. Drag tabs out to remove access, or disconnect the session while keeping your tabs open. The optional hosted side panel requires a private pilot code. Local browsing requires the separate WebGPT MCP package and Node.js. Your assistant may send selected data to its AI provider. Share only tabs you trust the assistant to read and change.

## Release checklist

- Run `npm run package:store && npm run test:store` on the release checkout. Review `webgpt-chrome-store.zip`, the root manifest, icons, local connection page and included notices. No credentials, signing key or stable ID are embedded.
- Use an isolated Chrome profile. Start the local package with `--extension --extension-id <unpacked-id>`. Verify a local picker on a harmless example page, explicit approval, an observable change, visible ownership and disconnect. Check that paired access is optional. For a reviewer, supply a usable public package or approved test instructions separately. Never distribute the pilot owner's credentials.
- Capture the picker and Sessions UI with synthetic pages and no private data. The test offers preview images via `WEBGPT_TEST_SCREENSHOTS_DIR`. Verify final imagery and listing requirements in the publisher dashboard.
- Review [the privacy draft](PRIVACY.md), operator contact, data retention and provider disclosures before hosting a public policy and submitting the Store privacy form. Review the debugger permission and general-purpose browser automation with the publisher. No remote scripts are bundled or imported into extension pages. Approved clients issue debugger commands, which can include evaluation on the selected page.
- With publisher authorization, create a draft listing and record its stable ID. Update the local MCP release configuration and hosted backend allowlist with that ID before distribution. Test the signed build in a clean profile. Existing unpacked IDs and pairing storage do not transfer. Keep the pilot allowlist during migration if still needed.
- Check the npm package name, published version and default extension ID against the listing. Publication, hosted configuration and user installation are separate actions.
