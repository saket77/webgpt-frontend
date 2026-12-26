# WebGPT side panel

The React panel displays local pairing, active browser groups, internal chats, collapsible activity, questions and file cards. It talks only to the extension service worker through Chrome runtime messages. The worker holds the backend connection, credentials and files for connected chats. A **Download** click retrieves the chosen file from the worker, then the panel saves it through Chrome. See [download timing and limits](../../../README.md#download-files-from-a-chat).

From the repository root, run `npm ci`, `npm run build` and `npm run lint --workspace sidepanel-app`. Load the unpacked extension using the [setup guide](../../../README.md). The [browser checks](../../../CONTRIBUTING.md) run the built panel with Chrome APIs in a disposable headless profile.
