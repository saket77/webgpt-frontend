import { BACKEND_BASE_URL_STORAGE_KEY, DEFAULT_API_BASE_URL } from "../config.js";

export async function resolveBackendBaseUrl() {
  const stored = await chrome.storage.local.get(BACKEND_BASE_URL_STORAGE_KEY);
  const url = URL.parse(stored[BACKEND_BASE_URL_STORAGE_KEY] || DEFAULT_API_BASE_URL);
  if (!url || url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      Number(url.port || 80) >= 65535) {
    throw new Error("Patchwork requires a loopback backend URL.");
  }
  return url.origin;
}
