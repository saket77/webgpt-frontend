// This page has no external resources and is not web accessible. Clear the
// fragment before contacting the worker. Never pass it to the tab picker.
const fragment = location.hash;
history.replaceState(null, '', location.pathname);
async function connect() {
  if (window.top !== window || !fragment) throw new Error();
  const result = await chrome.runtime.sendMessage({ type: 'local-connect', fragment });
  if (!result?.value?.ready) throw new Error();
  const tab = await chrome.tabs.getCurrent();
  if (tab?.id !== undefined && tab.url === location.href && !tab.pendingUrl)
    await chrome.tabs.remove(tab.id);
}
void connect().catch(() => {
  document.querySelector('[role="status"]')!.textContent =
    'The local connection expired or could not start. Close this tab and reconnect from your planner.';
});
export {};
