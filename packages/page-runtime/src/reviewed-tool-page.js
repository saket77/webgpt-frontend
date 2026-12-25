export function listReviewedScopeNodes({ selector, shadowHosts = [] }) {
  let root = document;
  for (const host of shadowHosts) {
    const matches = root.querySelectorAll(host);
    if (matches.length !== 1 || !matches[0].shadowRoot) return [];
    root = matches[0].shadowRoot;
  }
  return Array.from(root.querySelectorAll(selector)).filter(element =>
    element.getClientRects().length && getComputedStyle(element).visibility === "visible");
}

// These functions are serialized into separate browser worlds. Only the
// execution world loads the reviewed source. The witness world reads the DOM.
export async function readScopedCheck({ kind, selector, shadowHosts = [], equals }, witnessSalt, scopeRoot) {
  const unavailable = issue => ({ present: false, ...(["visible", "committed"].includes(kind) && { issue }) });
  let root = scopeRoot || document;
  for (const host of shadowHosts) {
    const matches = root.querySelectorAll(host);
    if (matches.length !== 1 || !matches[0].shadowRoot) {
      return unavailable("shadow_scope_unavailable");
    }
    root = matches[0].shadowRoot;
  }
  const matches = root === scopeRoot && selector === ":scope" ? [scopeRoot] : root.querySelectorAll(selector);
  if (matches.length !== 1) {
    return unavailable(matches.length ? "ambiguous" : "missing");
  }
  const element = matches[0];
  if (!element.isConnected || !element.getClientRects().length ||
      getComputedStyle(element).visibility !== "visible") {
    return unavailable("hidden");
  }
  if (kind === "visible") return { present: true };

  if (kind === "committed") {
    const editable = element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement && ["text", "search", "email", "url", "tel", "number"].includes(element.type)) ||
      (element instanceof HTMLElement && element.isContentEditable);
    if (!editable || element.disabled || element.readOnly || element.closest('[inert],[aria-disabled="true"]')) {
      return unavailable("not_editable");
    }
  }

  if (kind === "unchanged") {
    // A replacement node with identical text must not pass as unchanged.
    // Keep identity and all page text private to the witness world.
    const identity = globalThis.__webgptReviewedWitness ||= {
      elements: new WeakMap(), next: 0, world: crypto.randomUUID(),
    };
    const nodes = element.querySelectorAll("*");
    if (nodes.length > 8192) return { present: false };
    const content = element.innerText ?? element.textContent ?? "";
    if (content.length > 64_000) return { present: false };
    function controlValue(node) {
      if (node instanceof HTMLInputElement) {
        if (["password", "file", "hidden"].includes(node.type)) return null;
        if (["checkbox", "radio"].includes(node.type)) return node.checked;
      }
      if (node instanceof HTMLSelectElement && node.multiple) {
        return Array.from(node.selectedOptions, option => option.value);
      }
      return typeof node.value === "string" ? node.value : null;
    }
    let length = content.length;
    function describe(node) {
      if (!identity.elements.has(node)) identity.elements.set(node, ++identity.next);
      const result = [identity.elements.get(node), node.localName, node.getAttribute("data-id") || node.id,
        node.getAttribute("aria-label") || "", controlValue(node)];
      length += JSON.stringify(result).length;
      return result;
    }
    const root = describe(element);
    const descendants = [];
    for (const node of nodes) {
      descendants.push(describe(node));
      if (length > 256_000) return { present: false };
    }
    const source = JSON.stringify([witnessSalt, identity.world, root, content, descendants]);
    if (source.length > 256_000) return { present: false };
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
    const value = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
    return { present: true, value };
  }

  function text(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || "";
    if (node.tagName === "BR") return "\n";
    if (node.tagName === "IMG") return node.getAttribute("alt") || "";
    const children = [...node.childNodes];
    if (children.length && children.every(child => child.tagName === "P" || child.tagName === "DIV")) {
      return children.map(child => child.childNodes.length === 1 && child.firstChild.tagName === "BR"
        ? "" : text(child)).join("\n");
    }
    return children.map(text).join("");
  }
  if (element instanceof HTMLInputElement) {
    if (["password", "file", "hidden"].includes(element.type)) return { present: false };
    if (["radio", "checkbox"].includes(element.type)) return { present: true, value: element.checked };
    if (element.type === "number" && typeof equals === "number") {
      return { present: Number.isFinite(element.valueAsNumber), value: element.valueAsNumber };
    }
  }
  const hasInputValue = typeof element.value === "string";
  const value = hasInputValue ? element.value : text(element);
  if (value.length > 12_000) return { present: false };
  // An exact static text witness can ignore indentation around the displayed text.
  // Retain the raw value for editable controls, committed text, and unequal names.
  const matchesDisplayText = kind === "value" && !hasInputValue && !element.isContentEditable &&
    typeof equals === "string" && value.trim() === equals;
  return { present: true, value: matchesDisplayText ? equals : value };
}

export async function runReviewedHandler({ action, tool, checks, navigation, workflow, operation, nativeFillToken }, scopeRoot) {
  const writes = [];
  const effects = [];
  let attempts = 0;
  let active = true;
  let dispatched = false;
  let nativeFillReady = false;
  let clickTarget;
  let keyTarget;
  let allowedKey;
  const key = path => JSON.stringify((path || []).map(({ selector, shadowHosts }) => [selector, shadowHosts || []]));
  const scope = key(tool.framePath);
  const localChecks = checks.filter(check => key(check.framePath) === scope);
  const writeChecks = localChecks.filter(check => check.kind === "committed");
  const controls = workflow ? tool.controls || [] : [];
  const visible = element => element?.isConnected && element.getClientRects().length &&
    getComputedStyle(element).visibility === "visible";
  const deny = () => {
    attempts += 1;
    throw new Error("The operation is outside the reviewed tool scope.");
  };

  function resolve(check) {
    let root = scopeRoot || document;
    for (const host of check.shadowHosts || []) {
      const matches = root.querySelectorAll(host);
      if (matches.length !== 1 || !matches[0].shadowRoot) return null;
      root = matches[0].shadowRoot;
    }
    const queried = root === scopeRoot && check.selector === ":scope" ? [scopeRoot] : root.querySelectorAll(check.selector);
    let matches = queried;
    if (check.kind === "click" && check.equals !== undefined) {
      const url = new URL(check.equals, location.href).href;
      matches = Array.from(queried).filter(element => element instanceof HTMLAnchorElement && element.href === url);
    }
    return matches.length === 1 && visible(matches[0]) ? matches[0] : null;
  }

  function permits(destination) {
    return navigation && ["http:", "https:"].includes(destination.protocol) &&
      destination.origin === navigation.origin && !destination.username && !destination.password &&
      (!navigation.expectedUrl || destination.href === navigation.expectedUrl) &&
      navigation.transitions.some(({ toUrl, toPathPrefix }) => toUrl === destination.href ||
        (toPathPrefix && (toPathPrefix === "/" || destination.pathname === toPathPrefix ||
          destination.pathname.startsWith(toPathPrefix + "/"))));
  }

  function usable(element) {
    return visible(element) && !element.disabled && !element.closest('[inert],[aria-disabled="true"]');
  }

  function prepareNativeFill(element, selection, value) {
    if (globalThis.__webgptNativeFill) return deny();
    let witnessed = false;
    function inScope() {
      if (!element.isConnected || !element.isContentEditable || !visible(element) ||
          (scopeRoot && !scopeRoot.contains(element)) ||
          element.closest('[inert],[aria-disabled="true"],[aria-readonly="true"]') ||
          element.textContent !== "" || !selection.isCollapsed || !element.contains(selection.anchorNode)) return false;
      let focused = element;
      for (let root = focused.getRootNode(); root; root = focused.getRootNode()) {
        if (root.activeElement !== focused) return false;
        if (!root.host) return root === document;
        focused = root.host;
      }
      return false;
    }
    if (!inScope()) return deny();

    // The tab's native input command follows focus. During this short lease,
    // allow exactly one matching insertion into the still-bound editor.
    const beforeInput = event => {
      if (!witnessed && event.isTrusted && event.inputType === "insertText" &&
          event.data === value && event.composedPath()[0] === element && inScope()) {
        witnessed = true;
      } else {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const blockSubmit = event => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const close = () => {
      window.removeEventListener("beforeinput", beforeInput, true);
      window.removeEventListener("submit", blockSubmit, true);
      window.clearTimeout(timer);
      if (globalThis.__webgptNativeFill === lease) delete globalThis.__webgptNativeFill;
    };
    const lease = Object.freeze({
      ready: token => token === nativeFillToken && !witnessed && inScope(),
      finish: token => {
        if (token !== nativeFillToken) return false;
        close();
        return witnessed;
      },
    });
    globalThis.__webgptNativeFill = lease;
    window.addEventListener("beforeinput", beforeInput, true);
    window.addEventListener("submit", blockSubmit, true);
    const timer = window.setTimeout(close, 5_000);
    nativeFillReady = true;
  }

  function fillPortableElement(element, value) {
    element.scrollIntoView({ block: "center", inline: "center" });
    element.focus();
    if (element.isContentEditable) {
      const document = element.ownerDocument;
      const selection = document.getSelection();
      if (element.textContent !== "" || !selection) return deny();
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      if (!element.contains(selection.anchorNode)) return deny();
      if (nativeFillToken) return prepareNativeFill(element, selection, value);
      if (value.includes("\n")) {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", value.replace(/\r\n?/g, "\n"));
        element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true, composed: true }));
      } else if (!document.execCommand("insertText", false, value)) {
        return deny();
      }
      return;
    }
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setValue = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    if (!setValue) return deny();
    setValue.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const primitives = Object.freeze({
    resolveElement(fieldKey) {
      if (!active) return deny();
      const matches = [...localChecks, ...controls].filter(check => check.fieldKey === fieldKey).map(resolve);
      return matches.length && matches[0] && matches.every(element => element === matches[0]) ? matches[0] : null;
    },
    async fillElement(element, value) {
      if (!element) return deny();
      const approved = active && tool.effect === "write" && writeChecks.find(check =>
        check.equals === value && resolve(check) === element && !writes.includes(check.fieldKey));
      const editable = element instanceof HTMLTextAreaElement ||
        (element instanceof HTMLInputElement && ["text", "search", "email", "url", "tel", "number"].includes(element.type)) ||
        (element instanceof HTMLElement && element.isContentEditable);
      if (!approved || !editable || element.disabled || element.readOnly || element.closest('[inert],[aria-disabled="true"]')) return deny();
      if (localChecks.some(check => check.kind === "empty" && check.fieldKey === approved.fieldKey) &&
          (element.value ?? element.textContent) !== "") return deny();
      const fillElement = operation ? fillPortableElement : globalThis.WebGPTRunnerModules.primitives.fillElement;
      writes.push(approved.fieldKey);
      const effect = fillElement(element, value, {
        exactTarget: true, nativeText: element.isContentEditable,
        ...(element.isContentEditable && value.includes("\n") && { nativeLineBreaks: true }),
      });
      effects.push(Promise.resolve(effect).then(() => true, () => false));
      return effect;
    },
    async clickElement(element) {
      if (!active || dispatched || !usable(element)) return deny();
      const reviewedControl = controls.some(control => control.kind === "click" && resolve(control) === element);
      let sameDocumentAnchor = false;
      if (element instanceof HTMLAnchorElement && element.hasAttribute("href")) {
        const target = element.getAttribute("target") || document.querySelector("base[target]")?.getAttribute("target");
        const destination = new URL(element.href, location.href);
        sameDocumentAnchor = operation?.kind === "click" && tool.effect === "write" && reviewedControl && !navigation &&
          destination.href !== location.href && (destination.protocol === "https:" || destination.protocol === "http:") &&
          destination.origin === location.origin && !destination.username && !destination.password;
        if (element.hasAttribute("download") || (target && target.toLowerCase() !== "_self") ||
            (!reviewedControl && !localChecks.some(check => resolve(check) === element)) ||
            (!permits(destination) && !sameDocumentAnchor &&
              !(reviewedControl && !navigation && destination.href === location.href))) return deny();
      } else if (!reviewedControl || !workflow ||
          (element.form && ["submit", "image", "reset"].includes(element.type))) return deny();
      dispatched = true;
      clickTarget = element;
      try {
        if (sameDocumentAnchor) {
          // Give the page its reviewed click while canceling the anchor's default navigation.
          const event = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, view: window });
          event.preventDefault();
          element.dispatchEvent(event);
        } else {
          element.click();
        }
      } finally {
        clickTarget = undefined;
      }
    },
    async pressElement(element, key) {
      if (!active || dispatched || !usable(element) ||
          !controls.some(control => control.kind === "press" && control.key === key && resolve(control) === element)) return deny();
      dispatched = true;
      keyTarget = element;
      allowedKey = key;
      try {
        element.focus();
        const options = { key, code: key === " " ? "Space" : key, bubbles: true, cancelable: true, composed: true };
        if (element.dispatchEvent(new KeyboardEvent("keydown", options)) && key === "Enter") {
          element.dispatchEvent(new KeyboardEvent("keypress", options));
        }
        element.dispatchEvent(new KeyboardEvent("keyup", options));
      } finally {
        keyTarget = undefined;
        allowedKey = undefined;
      }
    },
  });

  const block = event => {
    if (event.type === "submit" || (event.key === "Enter" &&
        (event.key !== allowedKey || event.composedPath()[0] !== keyTarget)) ||
        (event.type === "click" && event.composedPath()[0] !== clickTarget)) {
      attempts += 1;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const events = ["click", "keydown", "keypress", "keyup", "submit"];
  const close = () => {
    active = false;
    events.forEach(name => window.removeEventListener(name, block, true));
    if (globalThis.__webgptCloseScopedTool === close) delete globalThis.__webgptCloseScopedTool;
  };
  globalThis.__webgptCloseScopedTool = close;
  events.forEach(name => window.addEventListener(name, block, true));
  let ok = false;
  let workflowResult;
  try {
    if (operation) {
      // Portable click/press methods resolve the reviewed control. Witness checks read their own locators.
      const control = controls.find(({ kind, fieldKey }) => kind === operation.kind && fieldKey === operation.fieldKey);
      const element = operation.kind === "fill" ? primitives.resolveElement(operation.fieldKey) : control && resolve(control);
      if (!element) deny();
      switch (operation.kind) {
        case "fill":
          await primitives.fillElement(element, operation.value);
          break;
        case "click":
          await primitives.clickElement(element);
          break;
        case "press":
          await primitives.pressElement(element, operation.value);
          break;
        default:
          deny();
      }
      ok = true;
    } else {
      const result = await globalThis.WebGPTConnectorTools.run(action.type, action, {
        primitives, ...(workflow && { workflow }),
      });
      ok = result?.ok === true;
      if (workflow && ok && (result.data !== undefined || result.choices !== undefined)) {
        try {
          const encoded = JSON.stringify({ choices: result.choices, data: result.data });
          workflowResult = encoded.length <= 40_000 ? JSON.parse(encoded) : { invalidWorkflowResult: true };
        } catch {
          workflowResult = { invalidWorkflowResult: true };
        }
      }
    }
  } catch {
    // Preserve the dispatch evidence even when the handler fails.
  } finally {
    active = false;
    try {
      ok = (await Promise.all(effects)).every(Boolean) && ok;
    } finally {
      close();
    }
  }
  return { ok, writes, attempts, dispatched, ...(nativeFillReady && { nativeFillReady }), ...workflowResult };
}
