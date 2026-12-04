const maxResults = 30;
const defaultLimit = 16;
const axRoles = new Set([
  "alert", "button", "checkbox", "combobox", "dialog", "heading", "link", "listbox", "menuitem",
  "option", "radio", "searchbox", "slider", "spinbutton", "switch", "tab", "textbox",
]);

export function inspectionRequest(params) {
  const { query, selector, accessibility = false, limit = defaultLimit } = params;
  if (query !== undefined && (typeof query !== "string" || !query.trim() || query.length > 160) ||
      selector !== undefined && (typeof selector !== "string" || !selector.trim() || selector.length > 500) ||
      query !== undefined && selector !== undefined || typeof accessibility !== "boolean" ||
      !Number.isInteger(limit) || limit < 1 || limit > maxResults) {
    throw new Error("Use a bounded document inspection with either a text query or a CSS selector.");
  }
  return { query: query?.trim(), selector: selector?.trim(), accessibility, limit };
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
export function inspectVisibleDocument({ query, selector, limit, controls }) {
  const clean = value => typeof value === "string" ? value.slice(0, 400).replace(/\s+/gu, " ").trim().slice(0, 160) : "";
  const candidateSelector = ["dialog", "button", "a[href]", "input", "textarea", "select", "summary", "[role]",
    "[contenteditable]", "[aria-label]", "[aria-labelledby]", "h1", "h2", "h3"].join(",");
  const privateFields = 'input[type="password"],input[type="hidden"],[autocomplete="one-time-code"],[autocomplete^="cc-"],[autocomplete$="password"]';
  const attributeNames = ["id", "role", "aria-label", "name", "contenteditable", "placeholder", "data-testid", "type"];
  const editableRoles = new Set(["textarea", "textbox", "searchbox", "combobox", "select"]);
  const needle = query?.toLowerCase();
  const matched = [];
  let candidates;
  try { candidates = document.querySelectorAll(selector || candidateSelector); }
  catch { return { invalidSelector: true }; }

  const bound = Math.min(candidates.length, 2_000);
  function unique(candidate, element) {
    const matches = document.querySelectorAll(candidate);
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
  function selectorFor(element, attributes) {
    const tag = CSS.escape(element.localName);
    const id = stableId(element);
    if (id) return { selector: id, selectorKind: "stable" };
    const semantic = ["data-testid", "name", "role", "aria-label", "contenteditable", "placeholder"]
      .filter(key => attributes[key] !== undefined)
      .map(key => `[${key}=${cssString(element.getAttribute(key))}]`);
    for (const suffix of [...semantic, semantic.join("")].filter(Boolean)) {
      if (unique(tag + suffix, element)) return { selector: tag + suffix, selectorKind: "stable" };
    }
    if (selector && unique(selector, element)) return { selector, selectorKind: "requested" };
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
      const label = document.getElementById(id);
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
    const rank = Number(element === document.activeElement) * 8 + Number(inDialog) * 4 + Number(editable) * 2 + Number(inViewport);
    matched.push({ element, rank, item: { tag, ...(role && { role }), ...(name && { name }), attributes, editable, disabled, inViewport } });
  }

  matched.sort((left, right) => right.rank - left.rank);
  const selected = matched.slice(0, limit);
  const knownTargets = new Map();
  if (controls?.length && selected.length) {
    const selectedElements = new Set(selected.map(item => item.element));
    for (const { id, selector: controlSelector } of controls) {
      try {
        const matches = document.querySelectorAll(controlSelector);
        if (matches.length === 1 && selectedElements.has(matches[0])) {
          const ids = knownTargets.get(matches[0]) || [];
          ids.push(id);
          knownTargets.set(matches[0], ids);
        }
      } catch {
        // An invalid or stale extraction selector cannot identify an action target.
      }
    }
  }
  const elements = selected.map(({ element, item }) => {
    const ids = knownTargets.get(element);
    return { ...item, ...selectorFor(element, item.attributes), ...(!item.disabled && ids?.length === 1 && { targetId: ids[0] }) };
  });
  return { elements, examined: bound, truncated: candidates.length > bound || matched.length > limit };
}
