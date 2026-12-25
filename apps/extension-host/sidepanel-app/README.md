# Patchwork side panel

The React app shows one chat for the selected tab, progress, prompts and
connection status. Stop interrupts the current turn. New chat resets the
session. The service worker manages the debugger and backend connection.

Run `npm run build` from the frontend workspace root, then load or reload
`apps/extension-host/dist-extension` in Chrome. A standalone Vite preview
does not have the extension messaging APIs. Run `npm run lint` in this
directory to check the UI source.
