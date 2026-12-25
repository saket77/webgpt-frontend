# WebGPT for Chrome

The Chrome extension shares selected tabs from a signed-in browser with the local WebGPT service. A chat started in the side panel uses the service's internal planner. An external MCP client can request its own group of tabs without starting that planner. Each group has one controller. Both paths run through the same local Playwright engine.

## Set up a profile

1. Install the local WebGPT service and start the desired slot. Keep its eight-digit pairing code handy. For a source build, use Node.js 24 and run the commands below in this repository.
2. In Chrome 125 or later, open `chrome://extensions`, turn on Developer mode, and choose **Load unpacked**. Select `apps/extension-host/dist-extension` or the stable extension directory printed by the installer.
3. Open WebGPT from the Chrome toolbar. Enter the code shown by the installer or status command and select **Pair profile**. A successful pairing saves a scoped credential locally. Get a fresh code for each additional profile.
4. Send a message or start an external WebGPT MCP session. Check the client name and selected tabs in the picker, then choose **Share tabs** or **Cancel**.

```sh
npm ci
npm run build -- --slot dev
npm run smoke:extension
```

| Build | Service | Extension name |
| --- | --- | --- |
| `npm run build` | `127.0.0.1:4380` | WebGPT (Dev) |
| `npm run build -- --slot qa` | `127.0.0.1:4480` | WebGPT (QA) |

Each build replaces the same output directory. To run both slots at once, use separate unpacked copies in stable paths. Reload the extension in Chrome after replacing a build. For a ZIP of the current build, run `npm run package:extension -- --skip-build`.

## Using sessions

- Choose individual tabs, a free group, or a new blank tab. The picker can share HTTP, HTTPS and blank pages. Only share pages with a client you trust, including pages where you are signed in.
- Chrome colors each active group. Drag a tab in to share it, or out to revoke access. Pages opened from a shared tab can join the same group.
- **Sessions** shows clients, tab counts and a **Run ID** for each controller. Use **Copy** beside the ID to look up that run in the local service. Open an existing panel chat or choose **New chat** to start a separate one. External clients keep their own planner.
- **Stop** interrupts the current turn. Send a follow-up in the same panel chat. A stopped external client must disconnect and request fresh access. **Disconnect** releases the debugger and leaves tabs open. A disconnected group turns grey.
- Closing the side panel leaves the session active. Restarting the service worker or losing the local service ends active sessions. The extension retries the paired control connection, and a fresh session requires another picker approval.

## Find a run

Open `runs/<run-id>/timeline.md` inside the local service home for a readable timeline. The same directory contains ordered events in `events.jsonl` and Chrome events in `browser.jsonl`. A run belongs to one session, so a tool taught in one client and reused in another has two timelines. Copy both IDs before disconnecting if you want to compare them.

See [contributing](CONTRIBUTING.md) for verification, [permissions](CHROME_REVIEW_NOTES.md) and [security](SECURITY.md) for boundaries. The [adapted Microsoft Playwright extension code](apps/extension-host/src/bridge/UPSTREAM.md) is distributed under Apache-2.0. WebGPT's own code uses the [MIT license](LICENSE).
