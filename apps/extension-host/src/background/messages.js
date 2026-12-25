import { resolveBackendBaseUrl } from "./settings/backendConfig.js";
import { getSession } from "./state/sessionStore.js";
import {
  interruptCodexTurn,
  resetCodexBrowserRun,
  restoreCodexBrowserSession,
  sendCodexChat,
  startCodexBrowserRun,
} from "./runtime/codexBrowser.js";

function isSidePanel(sender) {
  return sender?.id === chrome.runtime.id &&
    sender?.url?.split(/[?#]/u, 1)[0] === chrome.runtime.getURL("sidepanel.html");
}

export function registerMessageHandlers() {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isSidePanel(sender)) return false;
    async function dispatch() {
      const { type, tabId, runId } = message ?? {};
      if (!Number.isSafeInteger(tabId) || tabId < 0) throw new Error("Select a Chrome tab first.");
      switch (type) {
        case "WEBGPT_GET_SESSION":
          await restoreCodexBrowserSession(tabId);
          return { ok: true, session: await getSession(tabId) };
        case "WEBGPT_START_AGENT":
          return { ok: true, result: await startCodexBrowserRun(tabId, message.goal, await resolveBackendBaseUrl()) };
        case "WEBGPT_STOP_AGENT":
          return interruptCodexTurn(tabId, runId);
        case "WEBGPT_RESET_SESSION":
          return resetCodexBrowserRun(tabId);
        case "WEBGPT_CODEX_SEND_MESSAGE":
        case "WEBGPT_CODEX_ANSWER":
          if (type === "WEBGPT_CODEX_ANSWER" && typeof message.promptId !== "string") {
            throw new Error("The Codex prompt is no longer active.");
          }
          return sendCodexChat(tabId, runId, {
            text: message.text,
            messageId: message.messageId,
            ...(type === "WEBGPT_CODEX_ANSWER" && { promptId: message.promptId }),
          });
        default:
          throw new Error("Unsupported Patchwork message.");
      }
    }
    void dispatch().then(sendResponse, error => sendResponse({ ok: false, error: error.message }));
    return true;
  });
}
