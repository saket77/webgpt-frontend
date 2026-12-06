import { parseBrowserUrl } from "./reviewed-tool.js";

function frameError(code, message) {
  return Object.assign(new Error(message), { code });
}

function stale() {
  return frameError("FRAME_DOCUMENT_STALE", "The selected frame or its execution context changed.");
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
    for (const key of ["tabId", "documentId", "rootUrl", "frameId", "loaderId", "contextId", "url"]) {
      if (current[key] !== binding[key]) throw stale();
    }
  }

  async function evaluate(target, binding, expression, { navigating = false } = {}) {
    await requireBinding(target, binding);
    // CDP context IDs can be reused across processes. Bind the read to the initialized world.
    const guarded = `globalThis[${JSON.stringify(binding.marker)}] === true && location.href === ${JSON.stringify(binding.url)}
      ? (${expression}) : {webgptStaleWorld: true}`;
    const result = await sendCommand(target, "Runtime.evaluate", {
      contextId: binding.contextId, expression: guarded, returnByValue: true, awaitPromise: true, timeout: 5_000,
    });
    if (result?.exceptionDetails || !result?.result) {
      throw frameError("FRAME_EVALUATION_FAILED", "Chrome could not evaluate the selected frame.");
    }
    if (result.result.value?.webgptStaleWorld) throw stale();
    if (!navigating) await requireBinding(target, binding).catch(() => { throw stale(); });
    return result.result.value;
  }

  return { resolveFrame, requireBinding, evaluate };
}
