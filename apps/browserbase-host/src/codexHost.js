import { setTimeout as delay } from "node:timers/promises";

const hostMethods = new Set(["read_binding", "inspect_document", "inspect_browser_effect", "capture_screenshot",
  "interact_browser", "run_reviewed_tool", "load_adapter", "unload_adapter", "recover_verification", "verify_candidate"]);
const workerEvents = ["Page.lifecycleEvent", "Page.frameNavigated", "Page.navigatedWithinDocument", "Runtime.executionContextCreated",
  "Runtime.executionContextDestroyed", "Runtime.executionContextsCleared"];
const interruptionMessages = {
  BROWSERBASE_DOCUMENT_CHANGED: "The selected Browserbase document changed. Start a new chat on the current page.",
  BROWSERBASE_DOCUMENT_UNAVAILABLE: "The selected Browserbase document is no longer available.",
  BROWSERBASE_VERIFICATION_UNCERTAIN: "The Browserbase operation ended without a certain receipt. See the run evidence.",
};

function pageUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url : null;
}

function interruption(code) {
  return Object.assign(new Error(interruptionMessages[code]), { code });
}

function sameBinding(actual, expected) {
  return ["tabId", "frameId", "documentId", "url"].every(key => actual?.[key] === expected?.[key]);
}

function permittedLanding(scope, url) {
  const target = pageUrl(url);
  const from = pageUrl(scope.from.url);
  if (!from || !target || target.origin !== scope.origin || from.origin !== scope.origin) return false;
  if (scope.mode === "exploration") return true;
  const pathMatches = (pathname, prefix) => typeof prefix === "string" &&
    (prefix === "/" || pathname === prefix || pathname.startsWith(prefix + "/"));
  return scope.transitions?.some(rule =>
    (rule.fromUrl === undefined ? pathMatches(from.pathname, rule.fromPathPrefix) : from.href === rule.fromUrl) &&
    (rule.toUrl === undefined ? pathMatches(target.pathname, rule.toPathPrefix) : target.href === rule.toUrl));
}

export async function bindBrowserbaseCodexHost({ browser, url, runtime, signal, workerRuntime, tabId = 0 }) {
  signal?.throwIfAborted();
  const expected = url === undefined ? null : pageUrl(url);
  if (url !== undefined && !expected) throw new Error("Set a valid HTTP(S) URL for the selected Browserbase page.");
  const pages = browser.contexts().flatMap(context => context.pages()).filter(page => {
    const current = pageUrl(page.url());
    return current && (!expected || current.href === expected.href);
  });
  if (pages.length !== 1) {
    throw new Error(pages.length ? "More than one Browserbase page matches. Leave one selected page at that URL."
      : "Open the selected page in Browserbase before starting the Codex chat.");
  }
  const [page] = pages;
  const selectedUrl = pageUrl(page.url());
  const cdp = await page.context().newCDPSession(page).catch(() => {
    signal?.throwIfAborted();
    throw interruption("BROWSERBASE_DOCUMENT_UNAVAILABLE");
  });
  const hostController = new AbortController();
  const hostSignal = signal ? AbortSignal.any([signal, hostController.signal]) : hostController.signal;
  let binding;
  let navigating;
  let verifier;
  let browserWorker;
  let activeCell;
  let activeCommandSignal;
  let changed = false;
  let closing;
  let pause;
  let pauseSequence = 0;

  function onFrame({ frame }) {
    if (frame.parentId) return;
    noteNavigation(frame.url);
  }
  function onHistory({ frameId, url: nextUrl }) {
    if (frameId === binding?.frameId) noteNavigation(nextUrl);
  }
  function noteNavigation(landing) {
    if (navigating) {
      navigating.moved = true;
      if (!permittedLanding(navigating.scope, landing)) navigating.rejected = true;
    } else {
      changed = true;
    }
  }
  function close() {
    if (closing) return closing;
    hostController.abort(new Error("The Browserbase chat is closed."));
    signal?.removeEventListener("abort", close);
    cdp.off("Page.frameNavigated", onFrame);
    cdp.off("Page.navigatedWithinDocument", onHistory);
    verifier?.close();
    closing = Promise.allSettled([cdp.detach(), closeWorker()]);
    return closing;
  }
  signal?.addEventListener("abort", close, { once: true });

  async function sendCommand(_target, method, params) {
    hostSignal.throwIfAborted();
    activeCommandSignal?.throwIfAborted();
    try {
      return await cdp.send(method, params);
    } catch (error) {
      hostSignal.throwIfAborted();
      activeCommandSignal?.throwIfAborted();
      if (navigating && /execution context was destroyed|cannot find context with specified id/iu.test(error.message)) {
        throw new Error("Execution context was destroyed during navigation.");
      }
      throw interruption("BROWSERBASE_DOCUMENT_UNAVAILABLE");
    }
  }

  async function readDocument(send = sendCommand) {
    const { frameTree } = await send(null, "Page.getFrameTree");
    const frame = frameTree?.frame;
    const current = pageUrl(frame?.url);
    if (!current || !frame?.id || !frame.loaderId) throw interruption("BROWSERBASE_DOCUMENT_UNAVAILABLE");
    if (frame.urlFragment) current.hash = frame.urlFragment;
    return { tabId, frameId: frame.id, documentId: frame.loaderId, origin: current.origin, url: current.href };
  }

  async function requireDocument() {
    if (changed || navigating?.rejected) throw interruption("BROWSERBASE_DOCUMENT_CHANGED");
    const actual = await readDocument();
    if (changed || !sameBinding(actual, binding)) throw interruption("BROWSERBASE_DOCUMENT_CHANGED");
    return actual;
  }

  async function performNavigation(_target, scope, dispatch, { reviewed = false } = {}) {
    const before = await requireDocument();
    if (navigating || scope?.origin !== before.origin || !["tabId", "documentId", "url"].every(key =>
      scope.from?.[key] === before[key]) ||
        (scope.mode === "exploration" ? reviewed || typeof scope.from.operationId !== "string" : !scope.transitions?.length)) {
      throw new Error("The Browserbase navigation does not match the approved document.");
    }
    const transition = { scope, moved: false, rejected: false };
    navigating = transition;
    try {
      let result;
      let dispatchError;
      try { result = await dispatch(); }
      catch (error) { dispatchError = error; }
      const deadline = Date.now() + 5_000;
      let sawDifferentDocument = false;
      for (;;) {
        if (transition.rejected) throw interruption("BROWSERBASE_DOCUMENT_CHANGED");
        const current = await readDocument();
        if (!sameBinding(current, before)) {
          sawDifferentDocument = true;
          const replacedContext = /execution context was destroyed/iu.test(dispatchError?.message || "");
          if (!permittedLanding(scope, current.url) || result?.ok === false || result?.uncertain === true ||
              dispatchError && !replacedContext) {
            throw interruption("BROWSERBASE_DOCUMENT_CHANGED");
          }
          if (current.documentId !== before.documentId) {
            await page.waitForLoadState("domcontentloaded", { timeout: Math.max(1, deadline - Date.now()) })
              .catch(() => { throw interruption("BROWSERBASE_DOCUMENT_UNAVAILABLE"); });
          }
          const settled = await readDocument();
          if (transition.rejected) throw interruption("BROWSERBASE_DOCUMENT_CHANGED");
          if (sameBinding(current, settled)) {
            await closeWorker();
            Object.assign(binding, settled);
            return { result, confirmedNavigation: replacedContext,
              navigation: { from: scope.from, to: { url: binding.url, documentId: binding.documentId, tabId } } };
          }
        }
        if ((!transition.moved && result?.ok === false) || Date.now() >= deadline) {
          if (transition.moved || sawDifferentDocument || dispatchError) {
            throw dispatchError || interruption("BROWSERBASE_DOCUMENT_CHANGED");
          }
          return { result };
        }
        await delay(60, undefined, { signal: activeCommandSignal || hostSignal });
      }
    } catch (error) {
      if (transition.moved) changed = true;
      throw error;
    } finally {
      navigating = undefined;
    }
  }

  function closeWorker() {
    const current = browserWorker;
    browserWorker = undefined;
    if (!current) return;
    current.bridge.close();
    for (const [method, forward] of current.listeners) current.cdp.off(method, forward);
    return Promise.allSettled([current.worker.close(), current.cdp.detach()]);
  }

  async function openWorker() {
    const workerCdp = await page.context().newCDPSession(page);
    let bridge;
    const listeners = new Map();
    try {
      const { targetInfo } = await workerCdp.send("Target.getTargetInfo");
      if (!targetInfo?.targetId || targetInfo.type !== "page" || targetInfo.url !== binding.url) {
        throw interruption("BROWSERBASE_DOCUMENT_CHANGED");
      }
      let ready = false;
      bridge = await workerRuntime.startCdpBridge({ target: targetInfo, signal: hostSignal,
        async request(method, params) {
          const cell = activeCell;
          cell?.signal?.throwIfAborted();
          if (!cell && (ready || method.startsWith("Input."))) throw new Error("No active browser cell.");
          await requireDocument();
          cell?.signal?.throwIfAborted();
          if (cell && (method.startsWith("Input.") ||
              ["Runtime.evaluate", "Runtime.callFunctionOn"].includes(method))) cell.mayHaveEffect = true;
          try { return await workerCdp.send(method, params); }
          catch { throw interruption("BROWSERBASE_DOCUMENT_UNAVAILABLE"); }
        },
      });
      for (const method of workerEvents) {
        const forward = params => bridge.event(method, params);
        listeners.set(method, forward);
        workerCdp.on(method, forward);
      }
      const worker = await workerRuntime.startBrowserWorker({ endpoint: bridge.endpoint, signal: hostSignal });
      ready = true;
      browserWorker = { worker, cdp: workerCdp, bridge, listeners };
      return worker;
    } catch (error) {
      bridge?.close();
      for (const [method, forward] of listeners) workerCdp.off(method, forward);
      await workerCdp.detach().catch(() => {});
      throw error?.code?.startsWith("BROWSERBASE_") ? error : new Error("The isolated Browserbase worker could not bind the selected page.");
    }
  }

  async function runBrowserCell({ code, signal: cellSignal }) {
    if (activeCell || pause) throw new Error("Browserbase is busy or browser writes are paused.");
    const cell = { signal: cellSignal, mayHaveEffect: false };
    activeCell = cell;
    const abort = () => { void closeWorker(); };
    cellSignal?.addEventListener("abort", abort, { once: true });
    try {
      cellSignal?.throwIfAborted();
      await requireDocument();
      if (browserWorker?.worker.closed) await closeWorker();
      const worker = browserWorker?.worker ?? await openWorker();
      cellSignal?.throwIfAborted();
      const output = await worker.runCell({ code });
      await requireDocument();
      if (output.success || !cell.mayHaveEffect) return output;
      const state = pauseWrites({ method: "browser_js", settled: true });
      return { ...output, contentItems: [...output.contentItems,
        { type: "inputText", text: JSON.stringify({ writePaused: true, pauseId: state.id }) }] };
    } catch (error) {
      if (cell.mayHaveEffect) pauseWrites({ method: "browser_js", settled: true });
      await closeWorker();
      if (cellSignal?.aborted) throw cellSignal.reason;
      const message = error?.code?.startsWith("BROWSERBASE_") ? error.message : "The Browserbase cell did not complete.";
      return { success: false, contentItems: [{ type: "inputText", text: message }] };
    } finally {
      cellSignal?.removeEventListener("abort", abort);
      activeCell = undefined;
    }
  }

  function pauseWrites(details) {
    pause ??= { id: ++pauseSequence, ...details };
    return pause;
  }

  const writePause = {
    current: () => pause,
    pause: pauseWrites,
    resume(id, status) {
      if (pause?.id !== id || pause.status !== status || !["confirmed", "unchanged"].includes(status)) return false;
      pause = undefined;
      return true;
    },
    async recoverBrowserCell({ confirmedPauseId } = {}) {
      if (pause?.method !== "browser_js") return;
      if (confirmedPauseId === pause.id) {
        await requireDocument();
        pause = undefined;
        return { status: "user_confirmed" };
      }
      return { status: "unknown", pauseId: pause.id };
    },
  };

  try {
    cdp.on("Page.frameNavigated", onFrame);
    cdp.on("Page.navigatedWithinDocument", onHistory);
    await sendCommand(null, "Page.enable");
    binding = await readDocument();
    if (!selectedUrl || binding.url !== selectedUrl.href) throw interruption("BROWSERBASE_DOCUMENT_CHANGED");
    changed = false;
    const initial = { ...binding };
    verifier = runtime.createCodexPageRuntime({
      primary: binding, requireDocument, sendCommand, performNavigation, readAsset: runtime.readAsset,
      frameInspectionDriver: runtime.createWorkflowFrameDriver?.({ requireDocument, sendCommand }),
      isStopped: () => Boolean(hostSignal.aborted || activeCommandSignal?.aborted),
    });

    async function host(method, params = {}, { write, signal: commandSignal } = {}) {
      hostSignal.throwIfAborted();
      if (!hostMethods.has(method)) throw new Error("This command is unavailable in the Browserbase host.");
      if (activeCommandSignal) throw new Error("Finish the active Browserbase operation.");
      activeCommandSignal = commandSignal;
      let dispatched = false;
      try {
        const current = await requireDocument();
        if (method === "read_binding") return { binding: current, runtimeIdentity: runtime.runtimeIdentity };
        dispatched = true;
        const result = await verifier.handle(method, params);
        if (result.execution?.uncertain || result.verification?.uncertain) {
          const recoveryId = result.execution?.recoveryId || result.verification?.recoveryId;
          if (write) pauseWrites({ method, operationId: params.operationId, recoveryId, settled: true });
        }
        await requireDocument();
        if (method === "recover_verification" && pause?.recoveryId && pause.recoveryId === result.recoveryId) pause.status = result.status;
        return result;
      } catch (error) {
        if (write && dispatched) {
          pauseWrites({ method, operationId: params.operationId, settled: false });
          error.uncertain = true;
        }
        throw error;
      } finally {
        activeCommandSignal = undefined;
      }
    }

    return { binding: initial, host, writePause, ...(workerRuntime?.browserWorkerAvailable() && { runBrowserCell }), close };
  } catch (error) {
    await close();
    throw error;
  }
}
