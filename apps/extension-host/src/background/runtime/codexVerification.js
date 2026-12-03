const CHECK_KINDS = new Set(["visible", "value", "committed", "empty", "unchanged"]);

function sameValue(actual, expected) {
  if (Array.isArray(actual) && Array.isArray(expected)) {
    return actual.length === expected.length && actual.every((value, index) => Object.is(value, expected[index]));
  }
  return Object.is(actual, expected);
}

export function verificationChecks(input) {
  if (!Array.isArray(input) || !input.length || input.length > 32) {
    throw new Error("The adapter requires bounded independent verification checks.");
  }
  for (const { kind, fieldKey, selector } of input) {
    if (!CHECK_KINDS.has(kind) || typeof fieldKey !== "string" || !fieldKey.trim() ||
        typeof selector !== "string" || !selector.trim() || selector.length > 1200) {
      throw new Error("The adapter has an invalid verification target.");
    }
  }
  return input;
}

export function plannedWrites(input, checks) {
  const fields = input?.fieldValues;
  if (fields === undefined) return [];
  if (!fields || typeof fields !== "object" || Array.isArray(fields) ||
      !Object.keys(fields).length || Object.keys(fields).length > 32) {
    throw new Error("The candidate must supply bounded field values.");
  }
  return Object.entries(fields).map(([fieldKey, value]) => {
    const matching = checks.filter(check => (check.kind === "value" || check.kind === "committed") &&
      check.fieldKey === fieldKey && sameValue(check.equals, value));
    if (typeof value !== "string" || value.length > 12_000 ||
        !matching.length || matching.some(check => check.selector !== matching[0].selector)) {
      throw new Error("Every field write needs one approved target and an exact value check.");
    }
    return {
      fieldKey, value, selector: matching[0].selector,
      empty: checks.some(check => check.kind === "empty" && check.selector === matching[0].selector),
    };
  });
}

// Runs against the same document and resolver as the generic browser actions.
// A candidate's acceptance fields are reserved for its verified invocation.
export function blockedTeachingWrite(state, actions, protectedFields) {
  const editing = action => action.type === "fill" ||
    (action.type === "press" && /^(?:[a-z0-9]|Backspace|Delete|Enter)$/iu.test(action.key));
  const first = actions.findIndex(editing);
  if (first < 0) return -1;
  let fields;
  try {
    fields = protectedFields.flatMap(selector => [...document.querySelectorAll(selector)]);
  } catch {
    return first;
  }
  if (!fields.length) return -1;
  const { getControlById, resolveElement } = globalThis.WebGPTRunnerModules.resolver;
  return actions.findIndex(action => {
    if (!editing(action)) return false;
    try {
      const control = getControlById(state, action.targetId);
      const target = control ? resolveElement(control, action.type)?.el :
        action.type === "press" && !action.targetId ? document.activeElement : null;
      return !target || fields.some(field => field.contains(target) || target.contains(field));
    } catch {
      // The generic resolver may otherwise retarget a stale fill.
      return true;
    }
  });
}

// Runs in an extension-created isolated world that never loads a candidate.
export async function readChecks(checks, witnessSalt) {
  function visible(element) {
    return Boolean(element.isConnected && getComputedStyle(element).visibility === "visible" &&
      element.getClientRects().length);
  }

  function text(node) {
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.tagName === "IMG") return node.getAttribute("alt") || "";
    if (node.tagName === "BR") return "\n";
    const children = [...node.childNodes];
    if (children.length && children.every(child => child.tagName === "P" || child.tagName === "DIV")) {
      return children.map(child => child.childNodes.length === 1 && child.firstChild.tagName === "BR"
        ? "" : text(child)).join("\n");
    }
    return children.map(text).join("");
  }

  function value(element, equals) {
    if (element instanceof HTMLInputElement && ["password", "file", "hidden"].includes(element.type)) return null;
    if (element instanceof HTMLInputElement && ["radio", "checkbox"].includes(element.type)) return element.checked;
    if (element instanceof HTMLInputElement && element.type === "number" && typeof equals === "number") {
      return Number.isFinite(element.valueAsNumber) ? element.valueAsNumber : null;
    }
    if (element instanceof HTMLSelectElement && element.multiple) {
      const options = [...element.selectedOptions];
      return options.length <= 32 ? options.map(option => option.value.slice(0, 12_001)) : null;
    }
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ||
        element instanceof HTMLSelectElement) return element.value.slice(0, 12_001);
    return text(element).slice(0, 12_001);
  }

  function unavailable(detail) {
    return { identities: null, detail };
  }

  async function unchanged(matches) {
    const readKey = element => element.getAttribute("data-id") || element.getAttribute("data-key") || element.id;
    const readLabel = element => element.getAttribute("aria-label") || element.getAttribute("alt") || "";
    const keys = matches.map(readKey);
    const keyed = keys.every(Boolean) && new Set(keys).size === keys.length;
    // The persistent map belongs to the extension-created witness world alone.
    const local = keyed ? undefined : (globalThis.__WebGPTWitnessIdentity ||= {
      nodes: new WeakMap(), next: 0, id: crypto.randomUUID(),
    });
    const tokenFor = element => {
      if (!local) return null;
      if (!local.nodes.has(element)) local.nodes.set(element, ++local.next);
      return local.nodes.get(element);
    };
    const records = [];
    let totalNodes = 0;
    let totalLength = 0;
    const tooLarge = () => unavailable("The approved comparison is too large. Use a narrower selector for the same records.");
    for (const [index, element] of matches.entries()) {
      const content = element.innerText ?? element.textContent ?? "";
      const label = readLabel(element);
      const key = keys[index];
      totalLength += content.length + label.length + key.length;
      if (content.length > 64_000 || totalLength > 256_000) return tooLarge();
      const descendants = element.querySelectorAll("*");
      totalNodes += descendants.length + 1;
      if (totalNodes > 8_192) return tooLarge();
      const structure = [];
      for (const child of descendants) {
        if (!visible(child)) continue;
        const childKey = readKey(child);
        const childLabel = readLabel(child);
        totalLength += child.localName.length + childKey.length + childLabel.length;
        if (totalLength > 256_000) return tooLarge();
        structure.push([tokenFor(child), child.localName, childKey, childLabel]);
      }
      records.push([tokenFor(element), key, element.localName, label, content, structure]);
    }
    // Only the salted comparison token leaves the witness world. Raw text and
    // site identifiers never enter debug receipts or acceptance evidence.
    const bytes = new TextEncoder().encode(JSON.stringify([witnessSalt, local?.id, records]));
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return { identities: [...new Uint8Array(hash)] };
  }

  return Promise.all(checks.map(async ({ selector, kind, equals }) => {
    let nodes;
    try {
      nodes = document.querySelectorAll(selector);
    } catch (error) {
      if (kind !== "unchanged") throw error;
      return unavailable("The approved selector for the unchanged check is invalid.");
    }
    if (kind === "unchanged" && nodes.length > 2_048) {
      return unavailable("The approved comparison matches too many elements. Use a narrower selector for the same records.");
    }
    const matches = [...nodes].filter(visible);
    if (kind === "unchanged") {
      if (matches.length > 512) {
        return unavailable("The approved comparison matches too many visible elements. Use a narrower selector for the same records.");
      }
      try {
        return await unchanged(matches);
      } catch {
        return unavailable("Chrome could not capture a baseline for the approved unchanged check.");
      }
    }
    if (matches.length !== 1) return { visible: false };
    return { visible: true, ...(kind === "visible" ? {} : { value: value(matches[0], equals) }) };
  }));
}

export function checkBlockers(checks, before) {
  return checks.flatMap(({ kind, fieldKey }, index) => {
    const state = before[index];
    if (kind === "empty" && (!state?.visible || state.value !== "")) {
      return [{ kind, fieldKey, code: state?.visible ? "FIELD_NOT_EMPTY" : "FIELD_NOT_VISIBLE" }];
    }
    if (kind === "unchanged" && !Array.isArray(state?.identities)) {
      return [{ kind, fieldKey, code: "ELEMENT_IDENTITIES_UNAVAILABLE",
        detail: state?.detail || "Chrome could not capture a baseline for the approved unchanged check." }];
    }
    return [];
  });
}

export function checkEvidence(checks, before, after, writes, readCurrentValues = false) {
  return checks.map(({ kind, fieldKey, equals }, index) => {
    const current = after[index];
    const previous = before[index];
    let passed;
    switch (kind) {
      case "visible": passed = current?.visible === true; break;
      case "empty": passed = previous?.visible === true && previous.value === ""; break;
      case "unchanged": passed = Array.isArray(previous?.identities) && Array.isArray(current?.identities) &&
        sameValue(previous.identities, current.identities); break;
      case "committed": passed = current?.visible === true && sameValue(current.value, equals) &&
        !sameValue(previous?.value, equals) && writes.includes(fieldKey); break;
      default: passed = current?.visible === true &&
        (readCurrentValues ? current.value !== null && current.value !== undefined : sameValue(current.value, equals));
    }
    return { kind, fieldKey, passed };
  });
}

export function readData(checks, after) {
  const fields = new Map();
  let bytes = 0;
  for (const [index, { fieldKey, kind }] of checks.entries()) {
    const state = after[index];
    if (!state?.visible || !["value", "visible"].includes(kind) || (fields.has(fieldKey) && kind === "visible")) continue;
    const value = kind === "visible" ? true : state.value;
    const field = { fieldKey, value };
    bytes += new TextEncoder().encode(JSON.stringify(field)).byteLength;
    if (bytes > 12_000) break;
    fields.set(fieldKey, field);
  }
  return [...fields.values()];
}

// Runs in the candidate's own world. The installed handler receives a fresh,
// bounded capability object. Registration and state discovery never receive it.
export async function runScopedTool(state, action, writes, navigation) {
  const { fillElement } = globalThis.WebGPTRunnerModules.primitives;
  const candidates = new Map(writes.map(write => [write.fieldKey, write]));
  const written = [];
  const effects = [];
  let active = true;
  let clickTarget;
  let attempts = 0;
  let dispatched = false;

  function visible(element) {
    return element?.isConnected && getComputedStyle(element).visibility === "visible" &&
      element.getClientRects().length > 0;
  }

  function permits(destination) {
    return ["http:", "https:"].includes(destination.protocol) && destination.origin === navigation?.origin &&
      !destination.username && !destination.password &&
      navigation.transitions.some(({ toUrl, toPathPrefix }) => toUrl === destination.href ||
        (toPathPrefix && (toPathPrefix === "/" || destination.pathname === toPathPrefix ||
          destination.pathname.startsWith(toPathPrefix + "/"))));
  }

  const primitives = {
    async fillElement(element, value) {
      if (!active) throw new Error("The reviewed tool invocation has ended.");
      const record = [...candidates.values()].find(write => {
        const matches = document.querySelectorAll(write.selector);
        return matches.length === 1 && matches[0] === element && write.value === value;
      });
      const editable = element instanceof HTMLTextAreaElement ||
        (element instanceof HTMLInputElement && ["text", "search", "email", "url", "tel", "number"].includes(element.type)) ||
        (element instanceof HTMLElement && element.isContentEditable);
      if (!record || !editable || !visible(element) || written.includes(record.fieldKey) ||
          element.disabled || element.readOnly || element.closest('[inert],[aria-disabled="true"]') ||
          (record.empty && (element.value ?? element.textContent) !== "")) {
        attempts += 1;
        throw new Error("The field write is outside the approved adapter scope.");
      }
      written.push(record.fieldKey);
      const effect = fillElement(element, value, {
        exactTarget: true, nativeText: element.isContentEditable,
        ...(element.isContentEditable && value.includes("\n") && { nativeLineBreaks: true }),
      });
      effects.push(Promise.resolve(effect).then(() => true, () => false));
      return effect;
    },
    async clickElement(element) {
      if (!active) throw new Error("The reviewed tool invocation has ended.");
      const target = element?.getAttribute?.("target") || document.querySelector("base[target]")?.getAttribute("target");
      if (dispatched || !(element instanceof HTMLAnchorElement) || !visible(element) || !element.hasAttribute("href") ||
          element.hasAttribute("download") || (target && target.toLowerCase() !== "_self") ||
          !permits(new URL(element.href, location.href))) {
        attempts += 1;
        throw new Error("The navigation is outside the approved adapter scope.");
      }
      dispatched = true;
      clickTarget = element;
      element.click();
      clickTarget = undefined;
    },
  };

  const block = event => {
    if (event.type === "submit" || event.key === "Enter" || (event.type === "click" && event.target !== clickTarget)) {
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
  // Chrome can terminate execution without running the function's finally.
  globalThis.__webgptCloseScopedTool = close;
  events.forEach(name => window.addEventListener(name, block, true));
  let ok = false;
  try {
    const toolResult = await globalThis.WebGPTConnectorTools.run(action.type, action, {
      state, primitives: Object.freeze(primitives),
    });
    ok = toolResult?.ok === true;
  } catch {
    // Keep the receipt even when the adapter throws after dispatching an effect.
  } finally {
    active = false;
    try {
      const settled = await Promise.all(effects);
      ok = ok && settled.every(Boolean);
    } finally {
      close();
    }
  }
  return { ok, writes: written, attempts, dispatched };
}
