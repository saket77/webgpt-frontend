import { inspectionRequest } from "./codexDocumentInspection.js";

const actionKeys = {
  click: new Set(["type", "selector", "framePath", "shadowHosts", "expectNavigation"]),
  fill: new Set(["type", "selector", "framePath", "shadowHosts", "value"]),
  press: new Set(["type", "selector", "framePath", "shadowHosts", "key", "expectNavigation"]),
};

export function scopedInteractionRequest(action) {
  const type = action?.type;
  if (!Object.hasOwn(actionKeys, type) || typeof action.selector !== "string" ||
      Object.keys(action).some(key => !actionKeys[type].has(key)) ||
      action.expectNavigation !== undefined && typeof action.expectNavigation !== "boolean" ||
      type === "fill" && (typeof action.value !== "string" || action.value.length > 2500) ||
      type === "press" && (typeof action.key !== "string" ||
        !/^(?:[a-zA-Z0-9]|Arrow(?:Up|Down|Left|Right)|Escape|Tab|Backspace|Delete|Enter|Space)$/u.test(action.key))) {
    throw new Error("Provide one scoped click, fill, or key press.");
  }
  const { selector, framePath = [], shadowHosts = [] } = inspectionRequest({
    selector: action.selector, framePath: action.framePath, shadowHosts: action.shadowHosts,
  });
  return { ...action, selector, framePath, shadowHosts };
}

// Runs in a bound isolated world. No adapter code or extracted targets are loaded.
export function runScopedBrowserAction({ action, expectedUrl, origin, protectedFields }) {
  const fail = code => ({ ok: false, code });
  if (location.href !== expectedUrl) return fail("BROWSER_INTERACTION_DOCUMENT_STALE");
  const hiddenOrDisabled = element => element.closest('[aria-hidden="true"],[inert],:disabled,[aria-disabled="true"]') ||
    element.ownerDocument.defaultView.getComputedStyle(element).visibility !== "visible";
  const available = element => element.getClientRects().length && !hiddenOrDisabled(element);
  let root = document;
  let matches;
  try {
    for (const selector of action.shadowHosts) {
      const hosts = root.querySelectorAll(selector);
      const [host] = hosts;
      if (hosts.length !== 1 || !host.shadowRoot || hiddenOrDisabled(host)) {
        return fail("BROWSER_INTERACTION_SHADOW_UNAVAILABLE");
      }
      root = host.shadowRoot;
    }
    matches = root.querySelectorAll(action.selector);
  } catch {
    return fail("BROWSER_INTERACTION_INVALID_SELECTOR");
  }
  if (matches.length !== 1) {
    return fail(matches.length ? "BROWSER_INTERACTION_TARGET_AMBIGUOUS" : "BROWSER_INTERACTION_TARGET_MISSING");
  }
  const [element] = matches;
  if (!(element instanceof HTMLElement) || !available(element)) return fail("BROWSER_INTERACTION_TARGET_UNAVAILABLE");
  for (let view = window; view !== view.top && view.frameElement; view = view.parent) {
    if (!available(view.frameElement)) return fail("BROWSER_INTERACTION_TARGET_UNAVAILABLE");
  }

  const anchor = element.closest("a[href]");
  if (anchor) {
    const destination = URL.parse(anchor.href, location.href);
    const target = anchor.getAttribute("target") || document.querySelector("base[target]")?.getAttribute("target");
    if (!destination || !["http:", "https:"].includes(destination.protocol) || destination.origin !== origin ||
        destination.username || destination.password || anchor.hasAttribute("download") || target && target.toLowerCase() !== "_self") {
      return fail("BROWSER_INTERACTION_DESTINATION_OUT_OF_SCOPE");
    }
  }

  const control = element.closest('button,input,[role="button"],a[href]') || element.closest("label")?.control;
  const ownText = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join(" ");
  const label = (control?.getAttribute("aria-label") || element.getAttribute("aria-label") ||
    (control?.matches('input[type="button"]') ? control.value : control?.textContent || ownText)).replace(/\s+/gu, " ").trim();
  const sensitive = '[autocomplete="one-time-code"],[autocomplete^="cc-"],[autocomplete$="password"]';
  if (element.closest(sensitive) || control?.matches(sensitive) ||
      control?.matches('input[type="password"],input[type="file"],input[type="hidden"],input[type="submit"],input[type="image"],input[type="reset"]') ||
      control instanceof HTMLButtonElement && control.form && control.type !== "button" ||
      /^(?:send|send message|submit|publish|pay|delete)$/iu.test(label)) {
    return fail("BROWSER_INTERACTION_CONTROL_RESTRICTED");
  }

  if (action.type === "click") {
    element.click();
    return { ok: true };
  }

  const editing = action.type === "fill" || /^(?:[a-z0-9]|Backspace|Delete|Space|Enter)$/iu.test(action.key);
  try {
    if (editing && protectedFields.some(selector => [...root.querySelectorAll(selector)]
      .some(field => field.contains(element) || element.contains(field)))) {
      return fail("TEACHING_VERIFICATION_FIELD_PROTECTED");
    }
  } catch {
    return fail("TEACHING_VERIFICATION_FIELD_PROTECTED");
  }

  if (action.type === "press") {
    const activates = /^(?:Enter|Space)$/iu.test(action.key);
    if (activates && (element.closest("form") || element.form || element.isContentEditable || element.matches('textarea,[role="textbox"]'))) {
      return fail("BROWSER_INTERACTION_CONTROL_RESTRICTED");
    }
    element.focus();
    const key = action.key === "Space" ? " " : action.key;
    const options = { key, bubbles: true, cancelable: true, composed: true };
    element.dispatchEvent(new KeyboardEvent("keydown", options));
    element.dispatchEvent(new KeyboardEvent("keypress", options));
    element.dispatchEvent(new KeyboardEvent("keyup", options));
    return { ok: true };
  }

  const field = element.matches('input:not([type]),input:is([type="text"],[type="search"],[type="tel"],[type="url"],[type="email"],[type="number"]),textarea,select');
  if (!field && !element.isContentEditable || element.readOnly || element.getAttribute("aria-readonly") === "true") {
    return fail("BROWSER_INTERACTION_TARGET_UNAVAILABLE");
  }
  element.focus();
  if (field) {
    const native = { input: HTMLInputElement, textarea: HTMLTextAreaElement, select: HTMLSelectElement }[element.localName];
    Object.getOwnPropertyDescriptor(native.prototype, "value").set.call(element, action.value);
  } else element.textContent = action.value;
  element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  const committed = (field ? element.value : element.textContent) === action.value;
  return { ok: committed, committed, ...(!committed && { code: "BROWSER_INTERACTION_VALUE_NOT_COMMITTED" }) };
}
