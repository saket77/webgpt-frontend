# WebGPT side panel

The React panel displays local pairing, active browser groups, internal chats, collapsible activity and questions. It talks only to the extension service worker through Chrome runtime messages. The worker holds the backend connection and credentials.

From the repository root, run `npm ci`, `npm run build` and `npm run lint --workspace sidepanel-app`. Load the unpacked extension using the [setup guide](../../../README.md). The [browser checks](../../../CONTRIBUTING.md) run the built panel with Chrome APIs in a disposable headless profile.
