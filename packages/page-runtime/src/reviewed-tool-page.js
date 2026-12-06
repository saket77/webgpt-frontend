// These functions are serialized into separate browser worlds. Only the
// execution world loads the reviewed source. The witness world reads the DOM.
export async function readScopedCheck({ kind, selector, shadowHosts = [], equals }, witnessSalt) {
  let root = document;
  for (const host of shadowHosts) {
    const matches = root.querySelectorAll(host);
    if (matches.length !== 1 || !matches[0].shadowRoot) return { present: false };
    root = matches[0].shadowRoot;
  }
  const matches = root.querySelectorAll(selector);
  if (matches.length !== 1) return { present: false };
  const element = matches[0];
  if (!element.isConnected || !element.getClientRects().length ||
      getComputedStyle(element).visibility !== "visible") return { present: false };
  if (kind === "visible") return { present: true };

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
  const value = typeof element.value === "string" ? element.value : text(element);
  return value.length <= 12_000 ? { present: true, value } : { present: false };
}

export async function runReviewedHandler({ action, tool, checks, navigation, workflow }) {
  const writes = [];
  const effects = [];
  let attempts = 0;
  let active = true;
  let dispatched = false;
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
    let root = document;
    for (const host of check.shadowHosts || []) {
      const matches = root.querySelectorAll(host);
      if (matches.length !== 1 || !matches[0].shadowRoot) return null;
      root = matches[0].shadowRoot;
    }
    const queried = root.querySelectorAll(check.selector);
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

  const primitives = Object.freeze({
    resolveElement(fieldKey) {
      if (!active) return deny();
      const matches = [...localChecks, ...controls].filter(check => check.fieldKey === fieldKey).map(resolve);
      return matches.length && matches[0] && matches.every(element => element === matches[0]) ? matches[0] : null;
    },
    async fillElement(element, value) {
      const approved = active && tool.effect === "write" && writeChecks.find(check =>
        check.equals === value && resolve(check) === element && !writes.includes(check.fieldKey));
      const editable = element instanceof HTMLTextAreaElement ||
        (element instanceof HTMLInputElement && ["text", "search", "email", "url", "tel", "number"].includes(element.type)) ||
        (element instanceof HTMLElement && element.isContentEditable);
      if (!approved || !editable || element.disabled || element.readOnly || element.closest('[inert],[aria-disabled="true"]')) return deny();
      if (localChecks.some(check => check.kind === "empty" && check.fieldKey === approved.fieldKey) &&
          (element.value ?? element.textContent) !== "") return deny();
      const { fillElement } = globalThis.WebGPTRunnerModules.primitives;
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
      if (element instanceof HTMLAnchorElement && element.hasAttribute("href")) {
        const target = element.getAttribute("target") || document.querySelector("base[target]")?.getAttribute("target");
        const destination = new URL(element.href, location.href);
        if (element.hasAttribute("download") || (target && target.toLowerCase() !== "_self") ||
            (!reviewedControl && !localChecks.some(check => resolve(check) === element)) ||
            (!permits(destination) && !(reviewedControl && !navigation && destination.href === location.href))) return deny();
      } else if (!reviewedControl || !workflow ||
          (element.form && ["submit", "image", "reset"].includes(element.type))) return deny();
      dispatched = true;
      clickTarget = element;
      try {
        element.click();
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
  return { ok, writes, attempts, dispatched, ...workflowResult };
}
