import { preloadHostedRegistry } from "./runtime/codexBrowser.js";

function preloadAdapters() {
  void preloadHostedRegistry().catch(() => {});
}

export function registerInstallHandlers() {
  chrome.runtime.onInstalled.addListener(() => {
    chrome.sidePanel.setPanelBehavior({
      openPanelOnActionClick: true,
    });
    preloadAdapters();
  });
  chrome.runtime.onStartup.addListener(preloadAdapters);
}
