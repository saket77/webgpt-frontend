import { STORAGE_KEY } from "../config.js";
import { tabKey } from "../utils/common.js";

const sessions = new Map();
let hydratePromise = null;

export function getEmptySession(tabId) {
  return {
    tabId,
    attachedTabId: tabId,
    runId: "",
    running: false,
    events: [],
    finalResult: null,
  };
}

export async function ensureHydrated() {
  if (!hydratePromise) {
    hydratePromise = (async () => {
      const stored = await chrome.storage.session.get(STORAGE_KEY);
      const raw = stored?.[STORAGE_KEY] || {};

      for (const [key, value] of Object.entries(raw)) {
        sessions.set(key, value);
      }
    })();
  }

  await hydratePromise;
}

async function persistSessions() {
  const obj = {};
  for (const [key, value] of sessions.entries()) {
    obj[key] = value;
  }

  await chrome.storage.session.set({
    [STORAGE_KEY]: obj,
  });
}

export async function getSession(tabId) {
  await ensureHydrated();

  const key = tabKey(tabId);
  if (!sessions.has(key)) {
    sessions.set(key, getEmptySession(tabId));
    await persistSessions();
  }

  return sessions.get(key);
}

export async function saveSession(tabId, session) {
  sessions.set(tabKey(tabId), session);
  await persistSessions();
}

export async function replaceSession(tabId, session) {
  sessions.set(tabKey(tabId), session);
  await persistSessions();
}
