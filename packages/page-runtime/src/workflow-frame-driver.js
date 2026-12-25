import { parseBrowserUrl } from "./reviewed-tool.js";

const MAX_SCOPE_NODES = 32;

function frameError(code, message) {
  return Object.assign(new Error(message), { code });
}

function stale() {
  return frameError("FRAME_DOCUMENT_STALE", "The selected frame or its execution context changed.");
}

function scopeUnavailable() {
  return frameError("FRAME_SCOPE_UNAVAILABLE", "The reviewed element is no longer attached to the selected frame.");
}

function evaluationFailed() {
  return frameError("FRAME_EVALUATION_FAILED", "Chrome could not evaluate the selected frame.");
}

function validNodeId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function worldGuard(binding) {
  // CDP context IDs can be reused across processes. Bind the read to the initialized world.
  return `globalThis[${JSON.stringify(binding.marker)}] === true && location.href === ${JSON.stringify(binding.url)}`;
}

function sameOrigin(value, origin) {
  const url = parseBrowserUrl(value);
  return url && ["http:", "https:"].includes(url.protocol) && url.origin === origin && !url.username && !url.password;
}

function findFrameOwner({ selector, shadowHosts = [] }) {
  let root = document;
  for (const host of shadowHosts) {
    const matches = root.querySelectorAll(host);
    if (matches.length !== 1 || !matches[0].shadowRoot) return null;
    root = matches[0].shadowRoot;
  }
  const matches = root.querySelectorAll(selector);
  return matches.length === 1 && matches[0].localName === "iframe" ? matches[0] : null;
}

export function createWorkflowFrameDriver({ requireDocument, sendCommand }) {
  const worlds = new WeakMap();

  async function context(target, root, frame, realm = "inspection") {
    let cache = worlds.get(target);
    if (cache?.documentId !== root.documentId) {
      cache = { documentId: root.documentId, frames: new Map() };
      worlds.set(target, cache);
    }
    const key = JSON.stringify([frame.id, realm]);
    const prior = cache.frames.get(key);
    if (prior?.loaderId === frame.loaderId) return prior;
    const marker = `__webgpt_inspection_${crypto.randomUUID()}`;
    const { executionContextId } = await sendCommand(target, "Page.createIsolatedWorld", {
      frameId: frame.id, worldName: `webgpt-inspection-${crypto.randomUUID()}`, grantUniveralAccess: false,
    });
    if (!Number.isInteger(executionContextId)) throw stale();
    const initialized = await sendCommand(target, "Runtime.evaluate", {
      contextId: executionContextId,
      expression: `Object.defineProperty(globalThis, ${JSON.stringify(marker)}, {value: true}); true`,
      returnByValue: true,
    });
    if (initialized?.result?.value !== true) throw stale();
    const world = { loaderId: frame.loaderId, contextId: executionContextId, marker };
    cache.frames.set(key, world);
    return world;
  }

  async function resolveFrame(target, framePath = [], realm = "inspection") {
    const root = await requireDocument(target);
    const { frameTree } = await sendCommand(target, "Page.getFrameTree");
    if (frameTree?.frame?.id !== target.frameId) throw stale();
    let node = frameTree;
    for (const step of framePath) {
      const { result, exceptionDetails } = await sendCommand(target, "Runtime.evaluate", {
        contextId: (await context(target, root, node.frame)).contextId,
        expression: `(${findFrameOwner})(${JSON.stringify(step)})`, timeout: 5_000,
      });
      if (exceptionDetails || !result?.objectId) {
        throw frameError("FRAME_UNAVAILABLE", "The frame selector did not identify one iframe.");
      }
      try {
        const { node: owner } = await sendCommand(target, "DOM.describeNode", { objectId: result.objectId });
        let child = node.childFrames?.find(({ frame }) => frame.id === owner?.frameId);
        if (!child && owner?.backendNodeId) {
          for (const candidate of node.childFrames || []) {
            const frameOwner = await sendCommand(target, "DOM.getFrameOwner", { frameId: candidate.frame.id }).catch(() => null);
            if (frameOwner?.backendNodeId === owner.backendNodeId) {
              child = candidate;
              break;
            }
          }
        }
        if (!child || !sameOrigin(child.frame.url, target.origin) ||
            (child.frame.securityOrigin && child.frame.securityOrigin !== target.origin)) {
          throw frameError("FRAME_UNAVAILABLE", "The iframe is unavailable in the approved same-origin scope.");
        }
        node = child;
      } finally {
        await sendCommand(target, "Runtime.releaseObject", { objectId: result.objectId }).catch(() => {});
      }
    }
    const frame = node.frame;
    if (!frame.loaderId) throw stale();
    const { contextId, marker } = await context(target, root, frame, realm);
    const current = await requireDocument(target);
    if (current.documentId !== root.documentId || current.url !== root.url) throw stale();
    return {
      framePath, realm, tabId: target.tabId, documentId: root.documentId, rootUrl: root.url,
      frameId: frame.id, loaderId: frame.loaderId, contextId, marker, origin: target.origin,
      url: framePath.length ? frame.url + (frame.urlFragment || "") : root.url,
    };
  }

  async function requireBinding(target, binding) {
    const current = await resolveFrame(target, binding.framePath, binding.realm);
    for (const key of ["tabId", "documentId", "rootUrl", "frameId", "loaderId", "contextId", "url", "marker", "origin"]) {
      if (current[key] !== binding[key]) throw stale();
    }
  }

  async function listNodeIds(target, binding, expression) {
    await requireBinding(target, binding);
    const objectGroup = `webgpt-node-list-${crypto.randomUUID()}`;
    try {
      const { result, exceptionDetails } = await sendCommand(target, "Runtime.evaluate", {
        contextId: binding.contextId, objectGroup, timeout: 5_000,
        expression: `${worldGuard(binding)} ? (() => {
          const nodes = (${expression});
          if (!Array.isArray(nodes) || nodes.length > ${MAX_SCOPE_NODES}) return undefined;
          const copy = Array.from(nodes);
          return copy.every(node => node instanceof Element && node.isConnected &&
            node.ownerDocument === document) ? copy : undefined;
        })() : null`,
      });
      if (result?.subtype === "null") throw stale();
      if (exceptionDetails || result?.subtype !== "array" || !result.objectId) throw evaluationFailed();
      const { result: properties } = await sendCommand(target, "Runtime.getProperties", {
        objectId: result.objectId, ownProperties: true,
      });
      if (!Array.isArray(properties)) throw evaluationFailed();
      const elements = properties.filter(({ name }) => /^(?:0|[1-9][0-9]*)$/u.test(name))
        .sort((left, right) => Number(left.name) - Number(right.name));
      if (elements.length > MAX_SCOPE_NODES || elements.some(({ name, value }, index) =>
        Number(name) !== index || !value?.objectId)) throw evaluationFailed();
      const ids = await Promise.all(elements.map(async ({ value }) => {
        const { node } = await sendCommand(target, "DOM.describeNode", { objectId: value.objectId, depth: 0 });
        if (node?.nodeType !== 1 || !validNodeId(node.backendNodeId)) throw evaluationFailed();
        return node.backendNodeId;
      }));
      await requireBinding(target, binding).catch(() => { throw stale(); });
      return [...new Set(ids)];
    } finally {
      await sendCommand(target, "Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
    }
  }

  async function evaluateScoped(target, binding, expression, scopeId) {
    const objectGroup = `webgpt-node-scope-${crypto.randomUUID()}`;
    try {
      const { object } = await sendCommand(target, "DOM.resolveNode", {
        backendNodeId: scopeId, executionContextId: binding.contextId, objectGroup,
      }).catch(async () => {
        await requireBinding(target, binding).catch(() => { throw stale(); });
        throw scopeUnavailable();
      });
      if (!object?.objectId) throw scopeUnavailable();
      return await sendCommand(target, "Runtime.callFunctionOn", {
        objectId: object.objectId, returnByValue: true, awaitPromise: true, objectGroup,
        functionDeclaration: `function () {
          if (!(${worldGuard(binding)})) return {webgptStaleWorld: true};
          if (!(this instanceof Element) || !this.isConnected || this.ownerDocument !== document) {
            return {webgptStaleScope: true};
          }
          const scopeRoot = this;
          return (${expression});
        }`,
      });
    } finally {
      await sendCommand(target, "Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
    }
  }

  async function evaluate(target, binding, expression, { navigating = false, scopeId } = {}) {
    if (scopeId !== undefined && !validNodeId(scopeId)) throw scopeUnavailable();
    await requireBinding(target, binding);
    const result = scopeId === undefined
      ? await sendCommand(target, "Runtime.evaluate", {
        contextId: binding.contextId,
        expression: `${worldGuard(binding)} ? (${expression}) : {webgptStaleWorld: true}`,
        returnByValue: true, awaitPromise: true, timeout: 5_000,
      })
      : await evaluateScoped(target, binding, expression, scopeId);
    if (result?.exceptionDetails || !result?.result) throw evaluationFailed();
    if (result.result.value?.webgptStaleWorld) throw stale();
    if (result.result.value?.webgptStaleScope) throw scopeUnavailable();
    if (!navigating) await requireBinding(target, binding).catch(() => { throw stale(); });
    return result.result.value;
  }

  return { resolveFrame, requireBinding, evaluate, listNodeIds };
}
