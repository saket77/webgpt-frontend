# WebGPT for Chrome

One extension lets you choose which Chrome tabs to share with a local MCP client or a WebGPT side-panel chat. Each controller gets its own group. A paired chat can run alongside local sessions, and the same tab cannot belong to both.

## Connect a desktop planner

1. Install the extension in the Chrome profile you want to use. For an unpacked build, follow the instructions below and copy the ID in `chrome://extensions`.
2. In a desktop client on your Mac, configure a local stdio MCP server. The release command is `npx -y @webgpt/mcp@latest --extension`. Use it after the official package and extension are published. For pre-release testing, use the verified local package from the backend checkout and add `--extension-id <id>` for a different unpacked ID. To select a specific Chrome profile, append `--profile-dir-name "Profile 1"`, using its actual directory name.
3. Ask your planner to connect to WebGPT. Chrome opens a short-lived connection page, then the **WebGPT LOCAL** picker. Check the client label, select tabs or a group, and choose **Share tabs**. Only approve requests you initiated.
4. Open **Sessions** in the side panel to see the connection and revoke access. You can use local sessions without pairing the hosted pilot.

The desktop client launches the local WebGPT MCP process. It runs Playwright on your Mac and communicates with the extension over loopback. Your planner can still send observations to its own AI provider. An authorized private pilot can separately access hosted Pomerado and the library. The panel's pairing credential stays out of the local MCP handshake.

## Build and load the extension

Use Node.js 24 and Chrome 125 or later. The following command builds the extension with the production host pinned, runs smoke checks and creates `webgpt-chrome-store.zip` locally. It does not publish or install anything.

```sh
npm ci
npm run package:store
```

In `chrome://extensions`, turn on Developer mode and choose **Load unpacked**. Select a stable copy of `apps/extension-host/dist-extension`. Each build replaces that output directory. Keep separate stable directories for each unpacked build. Replace files in the same folder and reload to preserve that installation's ID, Chrome profile UUID and pairing. A Store installation has its own ID and storage.

| Build command | Paired side-panel service |
| --- | --- |
| `npm run package:store` | Production Railway service |
| `WEBGPT_HOSTED_ORIGIN=https://webgpt.example.test npm run build` | Specified HTTPS origin |
| `npm run build` | Dev on `127.0.0.1:4380` |
| `npm run build -- --slot qa` | QA on `127.0.0.1:4480` |

Every build can connect to local MCP clients. For a ZIP of the current unpacked output, use `npm run package:extension -- --skip-build`. See [release and review notes](CHROME_REVIEW_NOTES.md) for the separate Store and npm release steps.

## Start a side-panel chat

For the private pilot, the service operator must authorize the exact extension ID and provide a fresh eight-digit pairing code. Check the hostname, enter the code and choose **Pair profile**. For Dev or QA use the corresponding local service's code. Pair only with a service you trust with the contents of the tabs you share.

Send a message, review the picker and choose **Share tabs** or **Cancel**. The paired service runs its own planner and Playwright engine. Hosted chat and browser traffic use TLS with the host shown during pairing. Each hosted origin has its own credential. Never put a code or token into a build.

## Download files from a chat

Choose **Download** on a file card to save a copy through Chrome. A **CSV ready** card appears as soon as WebGPT exports a table, even while it works on the rest of your request. Other reports, PDFs and screenshots arrive with the final reply. Each turn can deliver up to 10 files, each at most 5 MiB and together at most 10 MiB.

If you press **Stop** or the turn fails, you can still download files already shown in the chat. Pending files stay unsent. If WebGPT reaches the 30-minute limit, it also sends verified pending files and marks the result incomplete.

You can close and reopen the panel while the chat stays connected. Save files before disconnecting or reloading the extension. Those actions clear the cards and leave files you downloaded on your device.

## Manage sessions

- Choose HTTP, HTTPS or blank tabs. Drag a tab into a colored group to share it or out to revoke access. Pages opened from shared tabs can join the same group.
- **Sessions** shows each controller, connection route, tab count and run ID. **Open chat** returns to a panel session. **New chat** starts another. **Stop** interrupts the current turn. Send a follow-up in the same panel chat, or reconnect a stopped external client.
- **Disconnect** releases the debugger and leaves tabs open. Closing the panel leaves sessions active. If a controller goes offline, its sessions end independently. The paired service reconnects automatically. A local client must reconnect with a fresh ticket. Restarting the worker ends all active sessions and fresh access requires another approval.
- Copy run IDs before disconnecting. For local MCP, look under `~/.webgpt/mcp/runs/<run-id>/`. For a side-panel chat, look in the paired service's `runs/<run-id>/`. Inspect `timeline.md`, `events.jsonl` and `browser.jsonl` privately. Teaching and reuse in different sessions have different IDs.

See [development checks](CONTRIBUTING.md), [privacy](PRIVACY.md) and [security](SECURITY.md). The [adapted Microsoft Playwright extension code](apps/extension-host/src/bridge/UPSTREAM.md) is distributed under Apache-2.0. WebGPT's own code uses the [MIT license](LICENSE).
