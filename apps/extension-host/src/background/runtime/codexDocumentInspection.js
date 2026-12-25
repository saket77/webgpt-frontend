const maxResults = 30;
const defaultLimit = 16;
const axRoles = new Set([
  "alert", "button", "checkbox", "combobox", "dialog", "heading", "link", "listbox", "menuitem",
  "option", "radio", "searchbox", "slider", "spinbutton", "switch", "tab", "textbox",
]);

export const TARGET_RESOLUTION_LIMIT = 8;

export function scopedTargetResolution(inspection, { framePath, shadowHosts }) {
  if (!Number.isSafeInteger(inspection?.selectorMatchCount) || inspection.selectorMatchCount < 2 ||
      !Array.isArray(inspection.elements)) return;
  return {
    selectorMatchCount: inspection.selectorMatchCount,
    truncated: inspection.truncated === true,
    candidates: inspection.elements.filter(element => typeof element.selector === "string" && !element.disabled)
      .slice(0, TARGET_RESOLUTION_LIMIT)
      .map(({ selector, selectorKind, tag, role, name, context, inViewport }) => ({
        selector, selectorKind, tag, role, name, context, inViewport, framePath, shadowHosts,
      })),
  };
}

export function inspectionError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function inspectionRequest(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw inspectionError("BROWSER_INSPECTION_INVALID_REQUEST", "Supply a bounded inspection request.");
  }
  const { query, selector, accessibility = false, limit = defaultLimit, framePath, shadowHosts, includeScopes } = params;
  const css = value => typeof value === "string" && value.trim() && value.length <= 1_000 && !/[\u0000-\u001f\u007f]/u.test(value);
  const validHosts = value => value === undefined || Array.isArray(value) && value.length <= 8 && value.every(css);
  const invalid = (code, message) => { throw inspectionError("BROWSER_INSPECTION_" + code, message); };
  if (query !== undefined && selector !== undefined) {
    invalid("QUERY_SELECTOR_CONFLICT", "Choose either query or selector for this inspection.");
  }
  if (query !== undefined && (typeof query !== "string" || !query.trim() || query.length > 160)) {
    invalid("INVALID_QUERY", "Use a non-empty text query of at most 160 characters.");
  }
  if (selector !== undefined && !css(selector)) {
    invalid("INVALID_SELECTOR_ARGUMENT", "Use a non-empty CSS selector of at most 1000 characters.");
  }
  if (typeof accessibility !== "boolean" || includeScopes !== undefined && typeof includeScopes !== "boolean") {
    invalid("INVALID_OPTIONS", "Set accessibility and includeScopes to true or false.");
  }
  if (accessibility && (selector !== undefined || includeScopes || shadowHosts?.length)) {
    invalid("MIXED_OPTIONS", "Use an accessibility text query or a DOM selector and scope.");
  }
  if (!validHosts(shadowHosts)) invalid("INVALID_SHADOW_HOSTS", "Use up to eight CSS selectors in shadowHosts.");
  if (framePath !== undefined && (!Array.isArray(framePath) || framePath.length > 8 || framePath.some(frame =>
    !frame || typeof frame !== "object" || Array.isArray(frame) ||
    Object.keys(frame).some(key => !["selector", "shadowHosts"].includes(key)) || !css(frame.selector) || !validHosts(frame.shadowHosts)))) {
    invalid("INVALID_FRAME_PATH", "Use up to eight framePath entries, each with an iframe selector and optional shadowHosts.");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > maxResults) {
    invalid("INVALID_LIMIT", "Set the inspection limit to an integer from 1 through 30.");
  }
  return { query: query?.trim(), selector: selector?.trim(), accessibility, limit, framePath, shadowHosts, includeScopes };
}

export function accessibleControls(nodes, query, limit) {
  const needle = query?.toLowerCase();
  const elements = [];
  for (const node of Array.isArray(nodes) ? nodes.slice(0, 4_000) : []) {
    const role = node.role?.value;
    if (node.ignored || !axRoles.has(role) || node.properties?.some(item => item.name === "hidden" && item.value?.value)) continue;
    const name = typeof node.name?.value === "string" ? node.name.value.trim().slice(0, 160) : "";
    if (!name && !["dialog", "searchbox", "textbox"].includes(role)) continue;
    if (needle && !`${role} ${name}`.toLowerCase().includes(needle)) continue;
    const disabled = Boolean(node.properties?.find(item => item.name === "disabled")?.value?.value);
    elements.push({ role, ...(name && { name }), disabled, editable: ["searchbox", "textbox"].includes(role) });
    if (elements.length >= limit) break;
  }
  return elements;
}

// Evaluated in an isolated Chrome world. The caller supplies data only.
export function inspectVisibleDocument({ query, selector, limit, shadowHosts = [], includeScopes }) {
  const clean = value => typeof value === "string" ? value.slice(0, 400).replace(/\s+/gu, " ").trim().slice(0, 160) : "";
  const candidateSelector = ["dialog", "button", "a[href]", "input", "textarea", "select", "summary", "[role]",
    "[contenteditable]", "[aria-label]", "[aria-labelledby]", "h1", "h2", "h3"].join(",");
  const privateFields = 'input[type="password"],input[type="hidden"],[autocomplete="one-time-code"],[autocomplete^="cc-"],[autocomplete$="password"]';
  const attributeNames = ["id", "role", "aria-label", "name", "contenteditable", "placeholder", "data-testid", "type"];
  const editableRoles = new Set(["textarea", "textbox", "searchbox", "combobox", "select"]);
  const scopeTags = new Set(["article", "aside", "dialog", "fieldset", "footer", "form", "header", "li", "main", "nav", "section"]);
  const scopeRoles = new Set(["banner", "complementary", "contentinfo", "dialog", "group", "listitem", "main", "navigation", "region", "row"]);
  const needle = query?.toLowerCase();
  const matched = [];
  let root = document;
  let candidates;
  try {
    for (const host of shadowHosts) {
      const matches = root.querySelectorAll(host);
      if (matches.length !== 1 || !matches[0].shadowRoot) return { shadowScopeUnavailable: true };
      root = matches[0].shadowRoot;
    }
    candidates = root.querySelectorAll(selector || candidateSelector);
  } catch { return { invalidSelector: true }; }

  const bound = Math.min(candidates.length, 2_000);
  function unique(candidate, element) {
    if (candidate.length > 1_000) return false;
    const matches = root.querySelectorAll(candidate);
    return matches.length === 1 && matches[0] === element;
  }
  function cssString(value) {
    return '"' + CSS.escape(value) + '"';
  }
  function stableId(element) {
    const id = element.id;
    // Framework-generated IDs make poor evidence selectors across tabs.
    if (id && id.length <= 100 && !/\d{3}|^:|^(?:ember|react)-?/iu.test(id)) {
      const candidate = `#${CSS.escape(id)}`;
      if (unique(candidate, element)) return candidate;
    }
  }
  const scopeCache = new WeakMap();
  function ancestorScopes(element) {
    const scopes = [];
    let node = element.parentElement;
    for (let depth = 0; node && depth < 8 && scopes.length < 4; depth += 1, node = node.parentElement) {
      if (!scopeCache.has(node)) {
        const { localName: tag } = node;
        const role = clean(node.getAttribute("role"));
        const name = clean(node.getAttribute("aria-label"));
        const rawLabel = node.getAttribute("aria-label");
        const testId = node.getAttribute("data-testid");
        const cssTag = CSS.escape(tag);
        let scope = stableId(node);
        if (!scope && testId && testId.length <= 160) scope = `${cssTag}[data-testid=${cssString(testId)}]`;
        if (!scope && rawLabel && name && rawLabel.length <= 160) scope = `${cssTag}[aria-label=${cssString(rawLabel)}]`;
        if (!scope && scopeRoles.has(role)) scope = `${cssTag}[role=${cssString(role)}]`;
        if (!scope && scopeTags.has(tag)) scope = cssTag;
        scopeCache.set(node, scope ? { node, scope, tag, role, name } : null);
      }
      const entry = scopeCache.get(node);
      if (entry) scopes.push(entry);
    }
    return scopes;
  }
  function selectorFor(element, attributes, requested = selector, scopes) {
    const tag = CSS.escape(element.localName);
    const id = stableId(element);
    if (id) return { selector: id, selectorKind: "stable" };
    const semantic = ["data-testid", "name", "role", "aria-label", "contenteditable", "placeholder"]
      .filter(key => attributes[key] !== undefined)
      .map(key => `[${key}=${cssString(element.getAttribute(key))}]`);
    const suffixes = [...new Set([...semantic, semantic.join("")].filter(Boolean))];
    for (const suffix of suffixes) {
      if (unique(tag + suffix, element)) return { selector: tag + suffix, selectorKind: "stable" };
    }
    if (requested && unique(requested, element)) return { selector: requested, selectorKind: "requested" };
    for (const { scope } of scopes ?? ancestorScopes(element)) {
      for (const suffix of [...suffixes, ""]) {
        const candidate = `${scope} ${tag}${suffix}`;
        if (unique(candidate, element)) return { selector: candidate, selectorKind: "stable" };
      }
    }
    const segments = [];
    let ancestor = element;
    while (ancestor && segments.length < 8) {
      const root = stableId(ancestor);
      if (root) segments.unshift(root);
      else {
        let position = 1;
        for (let sibling = ancestor.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
          if (sibling.localName === ancestor.localName) position += 1;
        }
        segments.unshift(`${CSS.escape(ancestor.localName)}:nth-of-type(${position})`);
      }
      const candidate = segments.join(" > ");
      if (unique(candidate, element)) return { selector: candidate, selectorKind: "structural" };
      ancestor = ancestor.parentElement;
    }
    return {};
  }
  for (let index = 0; index < bound; index += 1) {
    const element = candidates[index];
    if (!(element instanceof HTMLElement) || element.closest(`[aria-hidden="true"],[inert],${privateFields}`) ||
        !element.getClientRects().length || getComputedStyle(element).visibility !== "visible") continue;
    const tag = element.localName;
    const role = clean(element.getAttribute("role"));
    const editable = element.isContentEditable || editableRoles.has(role) || editableRoles.has(tag) ||
      element instanceof HTMLInputElement && !["button", "checkbox", "file", "radio", "reset", "submit"].includes(element.type);
    const attributes = Object.fromEntries(attributeNames.flatMap(key => {
      const value = element.getAttribute(key);
      if (value === null || value.length > 160) return [];
      return [[key, clean(value)]];
    }));
    const references = clean(element.getAttribute("aria-labelledby")).split(/\s+/u).slice(0, 4);
    const labelledBy = clean(references.map(id => {
      const label = root.getElementById(id);
      return !label?.isContentEditable && !label?.matches("input,textarea") ? clean(label?.textContent) : "";
    }).join(" "));
    const label = clean(element.labels?.[0]?.textContent);
    const labelText = !editable && (tag === "button" || tag === "a" || tag === "summary" || /^h[1-6]$/u.test(tag) ||
      ["button", "link", "heading", "option", "tab", "menuitem"].includes(role));
    const name = attributes["aria-label"] || labelledBy || label || attributes.placeholder ||
      (labelText && !element.querySelector("input,textarea,[contenteditable]") ? clean(element.innerText) : "");
    if (needle && !`${tag} ${role} ${name} ${Object.values(attributes).join(" ")}`.toLowerCase().includes(needle)) continue;
    const inDialog = Boolean(element.closest('dialog,[role="dialog"],[aria-modal="true"]'));
    const bounds = element.getBoundingClientRect();
    const inViewport = bounds.bottom > 0 && bounds.right > 0 && bounds.top < innerHeight && bounds.left < innerWidth;
    const disabled = element.matches(":disabled,[aria-disabled=true]");
    const rank = Number(element === root.activeElement) * 8 + Number(inDialog) * 4 + Number(editable) * 2 + Number(inViewport);
    matched.push({ element, rank, item: { tag, ...(role && { role }), ...(name && { name }), attributes, editable, disabled, inViewport } });
  }

  matched.sort((left, right) => right.rank - left.rank);
  const selected = matched.slice(0, limit);
  const controlKey = ({ tag, role, name }) => name ? JSON.stringify([name.toLowerCase()]) : JSON.stringify([tag, role]);
  const controlCounts = new Map();
  for (const { item } of matched) {
    const key = controlKey(item);
    controlCounts.set(key, (controlCounts.get(key) || 0) + 1);
  }
  const elements = selected.map(({ element, item }) => {
    const repeated = (selector && candidates.length > 1) || controlCounts.get(controlKey(item)) > 1;
    const scopes = repeated ? ancestorScopes(element) : undefined;
    const context = scopes?.slice(0, 2).map(({ node, scope, tag, role, name }) => ({
      tag, ...(role && { role }), ...(name && { name }), ...(unique(scope, node) && { selector: scope }),
    }));
    return { ...item, ...selectorFor(element, item.attributes, selector, scopes),
      ...(context?.length && { context }) };
  });
  const inspection = {
    elements, examined: bound, truncated: candidates.length > bound || matched.length > limit,
    ...(selector && { selectorMatchCount: candidates.length }),
    ...(selector && candidates.length === 1 && matched.length === 1 && { uniqueSelector: selector }),
    ...(selector && candidates.length > 1 && candidates.length === matched.length && matched.length <= limit &&
      { collectionSelector: selector }),
  };
  if (includeScopes) {
    const scopes = { frames: [], shadowHosts: [] };
    const hosts = root.querySelectorAll("*");
    const maxHosts = 8_000;
    const maxScopes = Math.min(limit, 12);
    for (let index = 0; index < Math.min(hosts.length, maxHosts); index += 1) {
      const node = hosts[index];
      if (node.localName !== "iframe" && !node.shadowRoot) continue;
      const entries = node.localName === "iframe" ? scopes.frames : scopes.shadowHosts;
      if (entries.length >= maxScopes) continue;
      const locator = selectorFor(node, Object.fromEntries(["data-testid", "name", "aria-label"]
        .filter(name => node.hasAttribute(name) && node.getAttribute(name).length <= 160)
        .map(name => [name, true])), null);
      if (locator.selector) entries.push(locator);
    }
    inspection.scopes = { ...scopes, truncated: hosts.length > maxHosts || scopes.frames.length === maxScopes || scopes.shadowHosts.length === maxScopes };
  }
  return inspection;
}
