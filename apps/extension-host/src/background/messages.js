import { ensureHydrated } from "./state/sessionStore.js";
import {
  getBackendConfiguration,
  resetStoredBackendBaseUrl,
  resolveBackendBaseUrl,
  setStoredBackendBaseUrl,
  setStoredLocalMintToken,
} from "./settings/backendConfig.js";
import {
  getMicrosoftExcelConfiguration,
  resetStoredMicrosoftExcelConfig,
  setStoredMicrosoftExcelConfig,
} from "./settings/microsoftExcelConfig.js";
import {
  getZohoBooksConfiguration,
  resetStoredZohoBooksConfig,
  setStoredZohoBooksConfig,
} from "./settings/zohoBooksConfig.js";
import {
  getMyInfoConfiguration,
  getMyInfoRunSnapshot,
  resetStoredMyInfoConfig,
  setStoredMyInfoConfig,
} from "./settings/myInfoConfig.js";
import {
  codexBrowserSocketUrl,
  isCodexBrowserRun,
  isHostedCodexBackend,
  resetCodexBrowserRun,
  restoreCodexBrowserSession,
  sendCodexChat,
  startCodexBrowserRun,
  stopCodexBrowserRun,
} from "./runtime/codexBrowser.js";
import {
  resetSession,
  requestStop,
  startAgent,
  startTemplateQueue,
  provideHintAndResume,
  confirmSuccess,
  rejectSuccessAndResume,
  resumeAfterAccess,
  getSessionState,
  attachSessionToTab,
  listArtifacts,
  detectSurfaceForTab,
  getGoogleSheetsAuthStatus,
  connectGoogleSheets,
  getMicrosoftExcelAuthStatus,
  connectMicrosoftExcel,
  getZohoBooksAuthStatus,
  connectZohoBooks,
} from "./controller/index.js";

async function getActiveTabId() {
  const [tab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });

  if (!tab?.id) {
    throw new Error("No active tab found.");
  }

  return tab.id;
}

function isSidePanel(sender) {
  return sender?.id === chrome.runtime.id &&
    sender?.url?.split(/[?#]/u, 1)[0] === chrome.runtime.getURL("sidepanel.html");
}

async function getCodexBackendForStart(message) {
  if (message.plannerClient !== undefined && !["codex", "classic"].includes(message.plannerClient)) {
    throw new Error("Unknown WebGPT planner client.");
  }
  if (message.plannerClient === "classic") return null;
  const requireCodex = message.plannerClient === "codex";
  if (message.isTemplate || message.artifactFileName || Object.keys(message.inputValues || {}).length > 0 ||
      message.attachments?.length || message.profileAttachments?.length) {
    if (requireCodex) throw new Error("Codex requires a text goal without saved inputs or attachments.");
    return null;
  }
  const baseUrl = await resolveBackendBaseUrl();
  const surface = message.surface || (await detectSurfaceForTab(message.tabId))?.surface;
  if (codexBrowserSocketUrl(baseUrl) && surface === "browser_dom") return baseUrl;
  if (requireCodex) throw new Error("Codex requires a supported WebGPT backend and a browser tab.");
  return null;
}

export function registerMessageHandlers() {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    (async () => {
      await ensureHydrated();

      if (message?.type === "WEBGPT_GET_SESSION") {
        if (await isCodexBrowserRun(message.tabId)) {
          if (!isSidePanel(sender)) throw new Error("Open the WebGPT side panel to view this run.");
          await restoreCodexBrowserSession(message.tabId);
        }
        const session = await getSessionState(message.tabId);
        sendResponse({ ok: true, session });
        return;
      }

      if (message?.type === "WEBGPT_RESET_SESSION") {
        if (await isCodexBrowserRun(message.tabId)) {
          if (!isSidePanel(sender)) throw new Error("Open the WebGPT side panel to reset this run.");
          sendResponse(await resetCodexBrowserRun(message.tabId));
          return;
        }
        const result = await resetSession(message.tabId);
        sendResponse(result);
        return;
      }

      if (message?.type === "WEBGPT_STOP_AGENT") {
        if (await isCodexBrowserRun(message.tabId)) {
          if (!isSidePanel(sender)) throw new Error("Open the WebGPT side panel to stop this run.");
          sendResponse(await stopCodexBrowserRun(message.tabId));
          return;
        }
        const result = await requestStop(message.tabId);
        sendResponse(result);
        return;
      }

      if (message?.type === "WEBGPT_START_AGENT") {
        const codexBackend = await getCodexBackendForStart(message);
        if (codexBackend) {
          if (!isSidePanel(sender)) throw new Error("Start Codex from the WebGPT side panel.");
          const result = await startCodexBrowserRun(message.tabId, message.goal, codexBackend);
          sendResponse({ ok: true, result });
          return;
        }
        const myInfo = await getMyInfoRunSnapshot();
        const result = await startAgent(
          message.tabId,
          message.goal || "",
          message.inputValues || {},
          message.isTemplate || false,
          message.artifactFileName || "",
          message.surface || "",
          myInfo,
          message.profileAttachments || [],
          message.attachments || [],
        );
        sendResponse({ ok: true, result });
        return;
      }

      if (message?.type === "WEBGPT_CODEX_SEND_MESSAGE" || message?.type === "WEBGPT_CODEX_ANSWER") {
        if (!isSidePanel(sender)) throw new Error("Use the WebGPT side panel to continue this run.");
        const answering = message.type === "WEBGPT_CODEX_ANSWER";
        if (answering && (typeof message.promptId !== "string" || !message.promptId)) {
          throw new Error("The Codex prompt is no longer active.");
        }
        sendResponse(await sendCodexChat(message.tabId, message.runId, {
          text: message.text,
          ...(answering ? { promptId: message.promptId } : { messageId: message.messageId }),
        }));
        return;
      }

      if (message?.type === "WEBGPT_START_TEMPLATE_QUEUE") {
        const myInfo = await getMyInfoRunSnapshot();
        const result = await startTemplateQueue(message.tabId, {
          goalTemplate: message.goalTemplate || "",
          inputSchema: message.inputSchema || [],
          inputValues: message.inputValues || {},
          artifactFileName: message.artifactFileName || "",
          surface: message.surface || "",
          myInfo,
        });
        sendResponse({ ok: true, result });
        return;
      }

      if (message?.type === "WEBGPT_PROVIDE_HINT") {
        const result = await provideHintAndResume(
          message.tabId,
          message.hint || "",
        );
        sendResponse({ ok: true, result });
        return;
      }

      if (message?.type === "WEBGPT_CONFIRM_SUCCESS") {
        const result = await confirmSuccess(message.tabId);
        sendResponse({ ok: true, result });
        return;
      }

      if (message?.type === "WEBGPT_REJECT_SUCCESS") {
        const result = await rejectSuccessAndResume(
          message.tabId,
          message.hint || "",
        );
        sendResponse({ ok: true, result });
        return;
      }

      if (message?.type === "WEBGPT_RESUME_AFTER_ACCESS") {
        const result = await resumeAfterAccess(message.tabId);
        sendResponse({ ok: true, result });
        return;
      }
      if (message?.type === "WEBGPT_LIST_ARTIFACTS") {
        const result = await listArtifacts();
        sendResponse({ ok: true, artifacts: result });
        return;
      }

      if (message?.type === "WEBGPT_GET_BACKEND_CONFIG") {
        const config = await getBackendConfiguration();
        const codexBrowserAvailable = Boolean(codexBrowserSocketUrl(config.baseUrl));
        sendResponse({
          ok: true,
          config: { ...config, codexBrowserAvailable,
            codexBrowserLocal: codexBrowserAvailable && !isHostedCodexBackend(config.baseUrl) },
        });
        return;
      }

      if (message?.type === "WEBGPT_SET_BACKEND_CONFIG") {
        const config = await setStoredBackendBaseUrl(message.baseUrl || "");
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_RESET_BACKEND_CONFIG") {
        const config = await resetStoredBackendBaseUrl();
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_SET_LOCAL_MINT_TOKEN") {
        if (!isSidePanel(sender)) {
          throw new Error("Open WebGPT Settings to manage the local mint token.");
        }
        const config = await setStoredLocalMintToken({
          baseUrl: message.baseUrl,
          token: message.token,
        });
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_GET_MICROSOFT_EXCEL_CONFIG") {
        const config = await getMicrosoftExcelConfiguration();
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_SET_MICROSOFT_EXCEL_CONFIG") {
        const config = await setStoredMicrosoftExcelConfig({
          tenantId: message.tenantId || "",
          clientId: message.clientId || "",
          scopes: message.scopes || "",
        });
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_RESET_MICROSOFT_EXCEL_CONFIG") {
        const config = await resetStoredMicrosoftExcelConfig();
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_GET_ZOHO_BOOKS_CONFIG") {
        const config = await getZohoBooksConfiguration();
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_SET_ZOHO_BOOKS_CONFIG") {
        const config = await setStoredZohoBooksConfig({
          dataCenter: message.dataCenter || "in",
          clientId: message.clientId || "",
          clientSecret: message.clientSecret || "",
          scopes: message.scopes || "",
        });
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_RESET_ZOHO_BOOKS_CONFIG") {
        const config = await resetStoredZohoBooksConfig();
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_GET_MY_INFO_CONFIG") {
        const config = await getMyInfoConfiguration();
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_SET_MY_INFO_CONFIG") {
        const config = await setStoredMyInfoConfig({
          enabledForRuns: message.enabledForRuns,
          text: message.text || "",
        });
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_RESET_MY_INFO_CONFIG") {
        const config = await resetStoredMyInfoConfig();
        sendResponse({ ok: true, config });
        return;
      }

      if (message?.type === "WEBGPT_ATTACH_TO_TAB") {
        if (await isCodexBrowserRun(message.tabId)) {
          throw new Error("This Codex run is bound to the tab it started in.");
        }
        const result = await attachSessionToTab(
          message.tabId,
          message.targetTabId,
        );
        sendResponse({ ok: true, result });
        return;
      }

      if (message?.type === "WEBGPT_ATTACH_TO_ACTIVE_TAB") {
        if (await isCodexBrowserRun(message.tabId)) {
          throw new Error("This Codex run is bound to the tab it started in.");
        }
        const activeTabId = await getActiveTabId();
        const result = await attachSessionToTab(message.tabId, activeTabId);
        sendResponse({ ok: true, result });
        return;
      }

      if (message?.type === "WEBGPT_GET_TAB_SURFACE") {
        const tabId = message.tabId || (await getActiveTabId());
        const result = await detectSurfaceForTab(tabId);
        sendResponse({ ok: true, ...result });
        return;
      }

      if (message?.type === "WEBGPT_GET_GOOGLE_SHEETS_AUTH_STATUS") {
        const result = await getGoogleSheetsAuthStatus();
        sendResponse(result);
        return;
      }

      if (message?.type === "WEBGPT_CONNECT_GOOGLE_SHEETS") {
        const result = await connectGoogleSheets();
        sendResponse(result);
        return;
      }

      if (message?.type === "WEBGPT_GET_MICROSOFT_EXCEL_AUTH_STATUS") {
        const result = await getMicrosoftExcelAuthStatus();
        sendResponse(result);
        return;
      }

      if (message?.type === "WEBGPT_CONNECT_MICROSOFT_EXCEL") {
        const result = await connectMicrosoftExcel();
        sendResponse(result);
        return;
      }

      if (message?.type === "WEBGPT_GET_ZOHO_BOOKS_AUTH_STATUS") {
        const result = await getZohoBooksAuthStatus();
        sendResponse(result);
        return;
      }

      if (message?.type === "WEBGPT_CONNECT_ZOHO_BOOKS") {
        const result = await connectZohoBooks();
        sendResponse(result);
        return;
      }

      sendResponse({
        ok: false,
        error: `Unknown message type: ${message?.type || "undefined"}`,
      });
    })().catch((error) => {
      sendResponse({
        ok: false,
        error: error?.message || String(error),
      });
    });

    return true;
  });
}
