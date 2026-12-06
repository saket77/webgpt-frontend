import { inspectionRequest } from "./codexDocumentInspection.js";

export function browserEffectRequest({ operationId, checks }) {
  if (typeof operationId !== "string" || !/^[a-z0-9._:-]{1,128}$/iu.test(operationId) ||
      !Array.isArray(checks) || !checks.length || checks.length > 8) {
    throw new Error("Browser effect inspection needs an operation ID and one to eight checks.");
  }
  return checks.map(check => {
    if (!check || !["value", "unchanged"].includes(check.kind) || typeof check.selector !== "string" ||
        Object.keys(check).some(key => !["kind", "selector", "framePath", "shadowHosts", "expectedValue"].includes(key)) ||
        (check.expectedValue !== undefined && (check.kind !== "value" ||
          typeof check.expectedValue !== "string" || check.expectedValue.length > 12_000))) {
      throw new Error("Browser effect inspection needs a scoped selector for each check.");
    }
    const { selector, framePath = [], shadowHosts = [] } = inspectionRequest(check);
    return { kind: check.kind, selector, framePath, shadowHosts,
      ...(check.expectedValue !== undefined && { expectedValue: check.expectedValue }) };
  });
}

// Runs in the extension-owned world. Page values and node IDs stay in that world.
export async function readBrowserEffect({ kind, selector, shadowHosts, expectedValue }, salt, readScopedCheck) {
  const sensitive = 'input:is([type="password"],[type="file"],[type="hidden"]),[autocomplete~="one-time-code" i],' +
    '[autocomplete*="password" i],[autocomplete*="cc-" i]';
  let root = document;
  for (const host of shadowHosts) {
    const matches = root.querySelectorAll(host);
    if (matches.length !== 1 || !matches[0].shadowRoot || matches[0].closest(sensitive)) return { present: false };
    root = matches[0].shadowRoot;
  }
  const matches = root.querySelectorAll(selector);
  if (matches.length !== 1) return { present: false };
  const [element] = matches;
  if (element.closest(sensitive)) return { present: false };
  if (kind === "value" && !element.isContentEditable &&
      !(element instanceof HTMLTextAreaElement) &&
      !(element instanceof HTMLInputElement && ["text", "email", "search", "url", "tel", "number"].includes(element.type))) {
    return { present: false };
  }
  const state = globalThis.__webgptBrowserEffectIdentity ||= { elements: new WeakMap(), world: crypto.randomUUID() };
  if (!state.elements.has(element)) state.elements.set(element, crypto.randomUUID());
  const result = await readScopedCheck({ kind, selector, shadowHosts }, salt);
  if (!result.present) return { present: false };
  const hash = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(JSON.stringify([salt, value])),
  )), byte => byte.toString(16).padStart(2, "0")).join("");
  const identity = await hash([state.world, state.elements.get(element)]);
  const fingerprint = kind === "unchanged" ? result.value : await hash(result.value);
  const current = root.querySelectorAll(selector);
  if (!element.isConnected || current.length !== 1 || current[0] !== element) return { present: false };
  let bounds;
  if (kind === "value" && window === window.top) {
    const rect = element.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth, rect.right);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    if ([left, top, right, bottom].every(Number.isFinite) && left < right && top < bottom) {
      bounds = { left, top, right, bottom };
    }
  }
  return {
    present: true, identity, fingerprint,
    ...(kind === "value" && { focused: document.hasFocus() && element.contains(root.activeElement) }),
    ...(bounds && { bounds }),
    ...(kind === "value" && expectedValue !== undefined && { matchesExpected: result.value === expectedValue }),
  };
}
