import { DEFAULT_API_BASE_URL } from "../config.js";
import { addEvent } from "../events.js";
import { getEmptySession, getSession, replaceSession, saveSession } from "../state/sessionStore.js";
import { hostedRegistryNamespace } from "../settings/hostedRegistryConfig.js";
import { resolveBackendBaseUrl } from "../settings/backendConfig.js";
import { chromeRuntimeIdentity as runtimeIdentity, createCodexPageRuntime, preloadCodexRuntime, resolveAndMountAdapters } from "./codexPageRuntime.js";
import { createWorkflowFrameDriver } from "./codexWorkflowFrameDriver.js";

const runsByTab = new Map();
const verificationRunsByTab = new Map();
const connectionTimeoutMs = 10_000;
const navigationTimeoutMs = 8_000;
const interruptTimeoutMs = 30_000;
const activityLimit = 100;
const activitySources = new Set(["codex", "chrome", "projection", "pomerado", "verification"]);
const activityPhases = new Set(["started", "completed", "failed", "notice"]);
const profileKey = "webgpt_codex_profile";
const hostedProfileKey = "webgpt_hosted_codex_profile";
const registryNamespacePattern = /^[a-f0-9]{64}$/u;
const profilePromises = new Map();
const utilityWorldPrefix = "__playwright_utility_world_";
const allowedMethods = new Set([
  "Accessibility.getFullAXTree",
  "DOM.describeNode",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.resolveNode",
  "DOM.scrollIntoViewIfNeeded",
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Log.enable",
  "Network.enable",
  "Page.addScriptToEvaluateOnNewDocument",
  "Page.captureScreenshot",
  "Page.createIsolatedWorld",
  "Page.enable",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.removeScriptToEvaluateOnNewDocument",
  "Page.setLifecycleEventsEnabled",
  "Runtime.callFunctionOn",
  "Runtime.enable",
  "Runtime.evaluate",
  "Runtime.getProperties",
  "Runtime.releaseObject",
  "Runtime.runIfWaitingForDebugger",
]);
const readOnlyCdpMethods = new Set([
  "Accessibility.getFullAXTree",
  "DOM.describeNode",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "Page.captureScreenshot",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
]);
const readOnlyHostMethods = new Set([
  "observe", "inspect_document", "inspect_browser_effect", "capture_screenshot", "recover_verification", "inspect_verification", "verify_workflow",
  "list_site_tools", "settle_adapter_verification",
]);
const writePauseError = "The tab is connected in read-only mode while WebGPT checks the previous action.";
const interruptingError = "Codex is stopping the current turn.";
const previewErrorCodes = new Set([
  "ADAPTER_PREVIEW_TARGET_MISMATCH", "ADAPTER_PREVIEW_SCOPE_MISMATCH", "ADAPTER_PREVIEW_OBSERVATION_STALE",
]);
const allowedEvents = new Set([
  "Page.lifecycleEvent",
  "Page.navigatedWithinDocument",
  "Runtime.executionContextCreated",
  "Runtime.executionContextDestroyed",
  "Runtime.executionContextsCleared",
]);

export function codexBrowserSocketUrl(baseUrl) {
  const url = URL.parse(baseUrl);
  if (!url) return null;
  if (isHostedCodexBackend(url)) return `wss://${url.host}/codex-browser`;
  const port = Number(url.port || 80);
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    port < 1 || port >= 65535
  ) {
    return null;
  }

  return `ws://127.0.0.1:${port + 1}/codex-browser`;
}

export function isHostedCodexBackend(baseUrl) {
  return URL.parse(baseUrl)?.href === `${DEFAULT_API_BASE_URL}/`;
}

function publish(run, kind, message, detail = {}, options) {
  return addEvent(run.tabId, {
    kind,
    runKind: "codex",
    runId: run.runId,
    message,
    ...detail,
  }, options);
}

function send(run, message) {
  if (run.socket?.readyState === WebSocket.OPEN) {
    run.socket.send(JSON.stringify(message));
    return true;
  }
  return false;
}

function queueUpdate(run, update) {
  const next = run.updates.then(update);
  run.updates = next.catch(error => console.warn("[WebGPT][codex]", error));
  return next;
}

function interruptActivities(session, messageId) {
  if (!session.codexActivity?.some(row => row.phase === "started")) return;
  const messages = session.codexMessages || [];
  const turnStart = messageId ? messages.findIndex(message => message.role === "user" && message.id === messageId) : -1;
  const earlier = new Set(turnStart > 0 ? messages.slice(0, turnStart).map(({ role, id }) => `${role}:${id}`) : []);
  const updatedAt = new Date().toISOString();
  session.codexActivity = session.codexActivity.map(row => {
    const anchor = row.afterMessage;
    return row.phase === "started" && (!anchor || !earlier.has(`${anchor.role}:${anchor.id}`))
      ? { ...row, phase: "interrupted", updatedAt }
      : row;
  });
}

function finish(run, status, message, { timeline, reason, detachedTabId, errorCode } = {}) {
  if (run.finished) return run.finishing;
  run.finished = true;
  run.pageRuntime?.close();
  clearTimeout(run.connectionTimer);
  clearTimeout(run.turnInterrupt?.timer);
  run.preparingAdapters?.abort();
  run.preparingAdapters = undefined;

  const uncertain = run.pendingEffects > 0 ||
    (status !== "completed" && (run.uncertain || run.dispatchedInput || run.writePaused));
  const summary = uncertain && !run.reportedUncertainty
    ? `${message} A browser action may have taken effect. Check the tab before retrying.`
    : message;
  if (run.socket) {
    try {
      if (status === "stopped" && reason === "user_stopped") {
        send(run, { type: "stop" });
      } else if (reason) {
        send(run, { type: "end", reason });
      }
      run.socket.close();
    } catch {
      // The socket may already have disconnected.
    }
  }

  const releaseDebugger = async target => {
    if (!target?.attachPromise || target.tabId === detachedTabId) return;
    await target.attachPromise.then(
      () => chrome.debugger.detach({ tabId: target.tabId }).catch(() => {}),
      () => {},
    );
  };

  function forgetRun() {
    if (runsByTab.get(run.tabId) === run) runsByTab.delete(run.tabId);
    if (run.verification) verificationRunsByTab.delete(run.verification.tabId);
  }

  const releasing = Promise.all([run.releasingBinding, releaseDebugger(run), releaseDebugger(run.verification)]);
  run.finishing = queueUpdate(run, async () => {
    await releasing;
    const session = await getSession(run.tabId);
    if (session.runId !== run.runId) return;

    session.running = false;
    session.codexStatus = status;
    session.codexCanInterrupt = false;
    session.codexWritePaused = false;
    session.codexPauseMessage = null;
    session.codexPrompt = null;
    interruptActivities(session);
    if (typeof timeline === "string") session.codexTimeline = timeline;
    session.finalResult = { summary, ...(errorCode && { errorCode }) };
    await publish(run, `codex_${status}`, summary, {
      ...(errorCode && { errorCode }),
      ...(uncertain && { uncertain }),
    }, { onPersisted: forgetRun });
  }).finally(forgetRun);
  return run.finishing;
}

function loseBinding(run, reason, detachedTabId) {
  if (run.finished || run.bindingLost) return;
  if (run.turnStatus !== "idle" || run.verification || run.pendingProof || run.hostBusy ||
      run.pendingEffects > 0 || run.uncertain || run.dispatchedInput || run.writePaused) {
    const message = reason === "document_changed"
      ? "The selected page navigated to a new document."
      : "Chrome detached from the selected tab.";
    void finish(run, "failed", message, { reason, detachedTabId });
    return;
  }
  run.bindingLost = true;
  run.pageRuntime.invalidate({ type: "disconnect" });
  const attachPromise = run.attachPromise;
  run.attachPromise = undefined;
  run.releasingBinding = detachedTabId === run.tabId || !attachPromise ? Promise.resolve() :
    attachPromise.then(() => chrome.debugger.detach({ tabId: run.tabId }).catch(() => {}), () => {});
  if (!send(run, { type: "binding_lost", reason })) {
    void finish(run, "failed", "The connection to the Codex browser service closed.");
    return;
  }
  void queueUpdate(run, async () => {
    const session = await getSession(run.tabId);
    if (run.finished || session.runId !== run.runId) return;
    session.codexBindingLost = true;
    await publish(run, "codex_activity", "Send a follow-up on this origin to reattach the browser.");
  });
}

async function requireDocument(run) {
  const frame = await chrome.webNavigation.getFrame({ tabId: run.tabId, frameId: 0 });
  if (
    !frame?.documentId ||
    frame.documentId !== run.documentId ||
    !urlOnOrigin(frame.url, run.origin)
  ) {
    throw new Error("The selected page navigated to a new document.");
  }
  return frame;
}

function urlOnOrigin(value, origin) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.origin === origin &&
      !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function withinPath(url, prefix) {
  if (typeof prefix !== "string" || !prefix.startsWith("/") || /^\/\/|[?#\\\s]/u.test(prefix)) return false;
  const root = prefix.replace(/\/+$/u, "") || "/";
  return root === "/" || url.pathname === root || url.pathname.startsWith(root + "/");
}

function navigationDestination(navigation, url) {
  const from = urlOnOrigin(navigation.from.url, navigation.origin);
  const to = urlOnOrigin(url, navigation.origin);
  if (!from || !to) return false;
  if (navigation.mode === "exploration") return true;
  return navigation.transitions.some(rule => rule && (
    (rule.fromUrl === undefined ? withinPath(from, rule.fromPathPrefix) : from.href === rule.fromUrl) &&
    (rule.toUrl === undefined ? withinPath(to, rule.toPathPrefix) : to.href === rule.toUrl)
  ));
}

function tabEventRun(tabId) {
  return runsByTab.get(tabId) || verificationRunsByTab.get(tabId);
}

function trackedNavigation(run, event) {
  const lease = run.navigationLease;
  if (!lease || lease.target.tabId !== event.tabId) return false;
  lease.began = true;
  if (!navigationDestination(lease.scope, event.url)) {
    const message = lease.scope.mode === "exploration" ? "The page navigated outside the selected site." :
      "The page navigated outside the approved workflow.";
    void finish(run, "failed", message, { reason: "document_changed" });
  } else {
    lease.lastEvent = Date.now();
  }
  return true;
}

function navigationUncertain() {
  return Object.assign(new Error("Chrome did not confirm how the approved browser action changed the page."), { uncertain: true });
}

async function performNavigation(run, target, scope, execute, { reviewed = false } = {}) {
  const before = await requireDocument(target);
  const from = scope?.from;
  const exploration = scope?.mode === "exploration";
  const approvedScope = exploration
    ? !reviewed && target === run && scope.transitions === undefined
    : scope?.mode === undefined && Array.isArray(scope?.transitions) &&
      scope.transitions.length > 0 && scope.transitions.length <= 20;
  if (run.finished || run.navigationLease || (target !== run && target !== run.verification) ||
      scope?.origin !== target.origin || from?.documentId !== before.documentId ||
      from?.url !== before.url || (reviewed ? from.tabId !== target.tabId :
        typeof from.observationId !== "string" || !from.observationId) || !approvedScope) {
    throw new Error("The navigation request does not match the approved browser document.");
  }
  const lease = { target, scope, began: false, lastEvent: 0 };
  run.navigationLease = lease;
  const deadline = Date.now() + navigationTimeoutMs;
  try {
    let result;
    try {
      result = await execute();
    } catch (error) {
      const replaced = /execution context was destroyed|cannot find context with specified id|inspected target navigated or closed/iu.test(error.message);
      if (!(exploration || reviewed) || !replaced) {
        throw error;
      }
      if (exploration) result = { ok: false, uncertain: true, code: "BROWSER_NAVIGATION_INTERRUPTED_WORLD" };
    }
    while (!run.finished) {
      const frame = await chrome.webNavigation.getFrame({ tabId: target.tabId, frameId: 0 }).catch(() => null);
      const moved = frame?.documentId && (frame.documentId !== before.documentId || frame.url !== before.url);
      if (moved) {
        if (!navigationDestination(scope, frame.url)) throw navigationUncertain();
        const documentChanged = frame.documentId !== before.documentId;
        const settled = Date.now() - lease.lastEvent >= 160 &&
          (!documentChanged || (await chrome.tabs.get(target.tabId)).status === "complete");
        if (settled) {
          if (result?.ok === false || result?.uncertain === true) {
            if (!exploration) throw navigationUncertain();
            result = { ...result, uncertain: true };
          }
          let debuggerPage;
          if (documentChanged) {
            // The existing debugger attachment follows top-level documents. Reset the
            // CDP domains so a new Playwright connection receives the new contexts.
            if (target === run && !run.hosted) {
              const debuggee = { tabId: run.tabId };
              await Promise.all(["Runtime", "Page", "Network", "Log"].map(domain =>
                chrome.debugger.sendCommand(debuggee, `${domain}.disable`).catch(() => {})));
            }
            const next = { tabId: target.tabId, documentId: frame.documentId, origin: target.origin };
            debuggerPage = await readDebuggerPage(run, next, frame);
          }
          const current = await chrome.webNavigation.getFrame({ tabId: target.tabId, frameId: 0 });
          if (run.finished) break;
          if (current?.documentId === frame.documentId && current.url === frame.url) {
            target.documentId = current.documentId;
            target.currentUrl = current.url;
            if (debuggerPage) {
              target.frameId = debuggerPage.frameId;
              if (target === run) resetExecutionContexts(run);
            }
            const confirmedNavigation = lease.began && documentChanged && result?.code === "BROWSER_NAVIGATION_INTERRUPTED_WORLD";
            return { result, confirmedNavigation,
              navigation: { from: scope.from, to: { url: current.url, documentId: current.documentId } },
              ...(debuggerPage && { target: debuggerPage.target }) };
          }
        }
      }
      const rejectedBeforeNavigation = !moved && !lease.began && result?.ok === false &&
        (!exploration || result.uncertain !== true);
      if (Date.now() >= deadline || rejectedBeforeNavigation) {
        if (lease.began || moved || frame?.documentId !== before.documentId || frame?.url !== before.url) throw navigationUncertain();
        return { result };
      }
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw navigationUncertain();
  } catch (error) {
    if (error.uncertain) throw error;
    throw navigationUncertain();
  } finally {
    if (run.navigationLease === lease) run.navigationLease = undefined;
  }
}

function scopedParams(run, method, params) {
  if (!allowedMethods.has(method)) throw new Error(`Unsupported browser command: ${method}.`);
  if (params == null) params = {};
  if (typeof params !== "object" || Array.isArray(params)) {
    throw new Error("Invalid browser command parameters.");
  }

  if (params.frameId !== undefined && params.frameId !== run.frameId) {
    throw new Error("The browser command targets another frame.");
  }
  if (
    (params.contextId !== undefined && !run.contextIds.has(params.contextId)) ||
    (params.executionContextId !== undefined && !run.contextIds.has(params.executionContextId)) ||
    params.uniqueContextId !== undefined
  ) {
    throw new Error("The browser command targets an unapproved execution context.");
  }
  if (method === "Page.addScriptToEvaluateOnNewDocument" || method === "Page.createIsolatedWorld") {
    if (
      typeof params.worldName !== "string" ||
      !params.worldName.startsWith(utilityWorldPrefix) ||
      (run.utilityWorld && run.utilityWorld !== params.worldName) ||
      (method === "Page.addScriptToEvaluateOnNewDocument" && params.source !== "")
    ) {
      throw new Error("Only Playwright's utility world can be initialized.");
    }
    run.utilityWorld = params.worldName;
    if (method === "Page.createIsolatedWorld") return { ...params, grantUniveralAccess: false };
  }
  if (method === "Page.removeScriptToEvaluateOnNewDocument" && !run.utilityScripts.has(params.identifier)) {
    throw new Error("The browser script does not belong to this run.");
  }

  return params;
}

async function executeBrowserCommand(run, { id, method, params }) {
  if (!Number.isSafeInteger(id) || typeof method !== "string" || run.finished) return;
  if (run.turnInterrupt) {
    send(run, { type: "cdp_result", id, error: interruptingError, dispatched: false });
    return;
  }
  if (run.hosted || run.hostBusy || run.bindingLost || run.verification) {
    send(run, { type: "cdp_result", id, error: "This browser operation requires the WebGPT host.", dispatched: false });
    return;
  }

  try {
    await requireDocument(run);
  } catch {
    await finish(run, "failed", "The selected page navigated to a new document.", {
      reason: "document_changed",
    });
    return;
  }
  if (run.finished) return;

  let dispatched = false;
  try {
    if (run.turnInterrupt) throw new Error(interruptingError);
    if (run.hostBusy) throw new Error("A WebGPT host operation is already running.");
    if ((run.writePaused || run.pageRuntime.hasUncertainWrite()) && !readOnlyCdpMethods.has(method)) throw new Error(writePauseError);
    const commandParams = scopedParams(run, method, params);
    const isInput = method.startsWith("Input.");
    const mayMutate = isInput || method === "Runtime.evaluate" ||
      method === "Runtime.callFunctionOn";
    if (mayMutate) {
      run.pendingEffects += 1;
      run.pageRuntime.invalidate();
    }
    let result;
    try {
      if (isInput) run.dispatchedInput = true;
      dispatched = true;
      result = await chrome.debugger.sendCommand({ tabId: run.tabId }, method, commandParams);
    } catch (error) {
      if (mayMutate) run.uncertain = true;
      throw error;
    } finally {
      if (mayMutate) run.pendingEffects -= 1;
    }
    if (!run.finished) {
      if (method === "Page.getFrameTree" && result?.frameTree?.frame) {
        result = { frameTree: { frame: result.frameTree.frame } };
      }
      if (method === "Page.createIsolatedWorld" && Number.isInteger(result?.executionContextId)) {
        run.contextIds.add(result.executionContextId);
      }
      if (method === "Page.addScriptToEvaluateOnNewDocument" && result?.identifier) {
        run.utilityScripts.add(result.identifier);
      } else if (method === "Page.removeScriptToEvaluateOnNewDocument") {
        run.utilityScripts.delete(commandParams.identifier);
      }
      send(run, { type: "cdp_result", id, result: result ?? {} });
    }
  } catch (error) {
    if (!run.finished) send(run, { type: "cdp_result", id, error: error.message, dispatched });
  }
}

async function executeHostCommand(run, { id, method, params }) {
  if (!Number.isSafeInteger(id) || typeof method !== "string" || run.finished) return;
  if (run.turnInterrupt) {
    send(run, { type: "host_result", id, error: interruptingError });
    return;
  }
  if (run.bindingLost || run.hostBusy || run.pendingEffects > 0) {
    send(run, { type: "host_result", id, error: "Another browser operation is running." });
    return;
  }
  if (run.writePaused && !readOnlyHostMethods.has(method)) {
    send(run, { type: "host_result", id, error: writePauseError });
    return;
  }
  if (method === "interact_browser" && (run.pendingProof || run.verification && !run.verificationSettled)) {
    send(run, { type: "host_result", id, error: "Finish reviewed candidate verification before performing an independent action." });
    return;
  }
  run.hostBusy = true;
  const mayMutate = method === "run_actions" || method === "interact_browser" || method === "verify_candidate";
  if (mayMutate) run.pendingEffects += 1;
  try {
    const result = method === "reset_browser_js" ? await resetBrowserJs(run) : await run.pageRuntime.handle(method, params);
    if (["verify_candidate", "recover_verification"].includes(method) && result?.verification?.passed === true) run.pendingProof = true;
    if (method === "settle_adapter_verification" && result?.settled === true) {
      run.pendingProof = false;
      if (run.verification) run.verificationSettled = true;
    }
    const uncertain = result?.execution?.uncertain === true || result?.verification?.uncertain === true;
    if (uncertain) run.uncertain = true;
    if (!run.finished) send(run, { type: "host_result", id, result, ...(uncertain && { uncertain: true }) });
  } catch (error) {
    if (error.uncertain === true) run.uncertain = true;
    if (!run.finished) send(run, { type: "host_result", id, error: error.message,
      ...((method === "verify_candidate" && previewErrorCodes.has(error.code) ||
        method === "inspect_document" && error.code?.startsWith("BROWSER_INSPECTION_")) && { errorCode: error.code }),
      ...(error.uncertain === true && { uncertain: true }) });
  } finally {
    if (mayMutate) run.pendingEffects -= 1;
    run.hostBusy = false;
  }
}

function setRunStatus(session, status) {
  session.codexStatus = status;
  session.running = ["connecting", "running", "stopping"].includes(status);
}

function canInterruptTurn(run) {
  return run.canInterruptTurn && run.turnMessage?.confirmed === true && !run.turnInterrupt &&
    ["running", "awaiting_user"].includes(run.turnStatus);
}

function appendMessage(session, message) {
  if (!["assistant", "user"].includes(message?.role) || typeof message.id !== "string" || !message.id ||
      typeof message.text !== "string" || !message.text.trim()) return;
  const messages = session.codexMessages || [];
  if (messages.some(item => item.id === message.id && item.role === message.role)) return;
  session.codexMessages = [...messages, { role: message.role, id: message.id, text: message.text.slice(0, 32_000) }].slice(-100);
}

function activityRow(activity) {
  const { id, source, phase, label, detail } = activity || {};
  if (typeof id !== "string" || !id.trim() || id.length > 128 ||
      !activitySources.has(source) || !activityPhases.has(phase) ||
      typeof label !== "string" || !label.trim()) return null;

  const at = new Date().toISOString();
  return {
    id, source, phase, label: label.trim().replace(/\s+/gu, " ").slice(0, 160),
    ...(typeof detail === "string" && detail.trim() && { detail: detail.trim().replace(/\s+/gu, " ").slice(0, 400) }),
    at,
    updatedAt: at,
  };
}

function storeActivity(session, activity) {
  const rows = session.codexActivity || [];
  const index = rows.findIndex(row => row.id === activity.id);
  const previous = rows[index];
  if (previous) {
    if (previous.source !== activity.source || (activity.phase === "started" && previous.phase !== "started")) return false;
    if (previous.phase === activity.phase && previous.label === activity.label && previous.detail === activity.detail) return false;
    activity.at = previous.at;
    if (previous.afterMessage) activity.afterMessage = previous.afterMessage;
  } else {
    const preceding = session.codexMessages?.at(-1);
    if (preceding) activity.afterMessage = { role: preceding.role, id: preceding.id };
  }
  session.codexActivity = previous
    ? rows.map((row, position) => position === index ? activity : row)
    : [...rows, activity].slice(-activityLimit);
  return true;
}

function handleTurnInterrupted(run, message) {
  const interrupt = run.turnInterrupt;
  if (!interrupt || message.messageId !== interrupt.messageId ||
      !["idle", "paused_read_only"].includes(message.status) ||
      typeof message.interrupted !== "boolean" || typeof message.writePaused !== "boolean") return;

  return queueUpdate(run, async () => {
    const session = await getSession(run.tabId);
    if (run.finished || session.runId !== run.runId || run.turnInterrupt !== interrupt) return;
    clearTimeout(interrupt.timer);
    run.turnInterrupt = undefined;
    run.turnMessage = undefined;
    const writePaused = message.writePaused || message.status === "paused_read_only" ||
      message.uncertain === true || run.uncertain || run.dispatchedInput || run.pendingEffects > 0;
    run.writePaused = writePaused;
    run.turnStatus = writePaused ? "paused_read_only" : "idle";
    setRunStatus(session, run.turnStatus);
    session.codexCanInterrupt = false;
    session.codexPrompt = null;
    session.codexWritePaused = writePaused;
    const detail = typeof message.message === "string" && message.message.trim();
    session.codexPauseMessage = writePaused ? detail || session.codexPauseMessage || writePauseError : null;
    let activity;
    if (message.interrupted) {
      interruptActivities(session, interrupt.messageId);
      activity = {
        ...activityRow({ id: crypto.randomUUID(), source: "codex", phase: "notice", label: "Stopped",
          ...(writePaused && { detail }) }),
        kind: "turn_interrupted",
      };
      storeActivity(session, activity);
    }
    await publish(run, "codex_activity", message.interrupted ? "Codex stopped." : "Codex conversation updated.", {
      ...(activity && { activity }),
    });
  });
}

function handleSocketMessage(run, data) {
  if (run.finished) return;
  const message = JSON.parse(data);
  if (message?.type === "cdp") return executeBrowserCommand(run, message);
  if (message?.type === "host") return executeHostCommand(run, message);
  if (message?.type === "browser_cell_settled") {
    run.dispatchedInput = false;
    return;
  }
  if (message?.type === "turn_interrupted") return handleTurnInterrupted(run, message);

  if (message?.type === "run" && ["running", "idle", "paused_read_only"].includes(message.status)) {
    clearTimeout(run.connectionTimer);
    const interrupting = Boolean(run.turnInterrupt);
    if (!interrupting) {
      run.turnStatus = message.status;
      if (message.status !== "running") run.turnMessage = undefined;
    }
    const canInterrupt = canInterruptTurn(run);
    const wasPaused = run.writePaused;
    if (message.status === "paused_read_only" || message.writePaused === true) {
      run.writePaused = true;
      if (message.uncertain === true) run.uncertain = true;
    } else if (message.writePaused === false) {
      run.writePaused = false;
      if (wasPaused) run.uncertain = false;
    }
    const writePaused = run.writePaused;
    return queueUpdate(run, async () => {
      const session = await getSession(run.tabId);
      if (session.runId !== run.runId) return;
      if (!interrupting) {
        setRunStatus(session, message.status);
        session.codexCanInterrupt = canInterrupt;
      }
      session.codexWritePaused = writePaused;
      if (!writePaused) session.codexPauseMessage = null;
      else if ((!wasPaused || message.status === "paused_read_only") && typeof message.message === "string") {
        session.codexPauseMessage = message.message;
      }
      if (message.bindingLost === true) session.codexBindingLost = true;
      if (!interrupting && message.status !== "running") session.codexPrompt = null;
      if (typeof message.timeline === "string") session.codexTimeline = message.timeline;
      await publish(run, "codex_activity", message.message ||
        (writePaused ? writePauseError :
          message.status === "idle" ? "Codex is ready for a follow-up." : "Codex is using the selected tab."));
    });
  }

  if (message?.type === "chat") {
    const startingTurn = !run.turnInterrupt && message.status === "running" &&
      (!run.canInterruptTurn || (run.turnMessage && message.message?.role === "user" &&
        message.message.id === run.turnMessage.id));
    if (startingTurn) {
      run.turnStatus = "running";
      if (run.canInterruptTurn) run.turnMessage.confirmed = true;
    }
    const canInterrupt = canInterruptTurn(run);
    return queueUpdate(run, async () => {
      const session = await getSession(run.tabId);
      if (session.runId !== run.runId) return;
      appendMessage(session, message.message);
      if (startingTurn) {
        setRunStatus(session, "running");
        session.codexCanInterrupt = canInterrupt;
      }
      await publish(run, "codex_activity", "Codex conversation updated.");
    });
  }

  if (message?.type === "prompt" && typeof message.prompt?.id === "string" &&
      typeof message.prompt?.message === "string") {
    const interrupting = Boolean(run.turnInterrupt);
    if (!interrupting) run.turnStatus = "awaiting_user";
    return queueUpdate(run, async () => {
      const session = await getSession(run.tabId);
      if (session.runId !== run.runId) return;
      const { id, message: question } = message.prompt;
      appendMessage(session, { role: "assistant", id, text: question });
      if (!interrupting) {
        session.codexPrompt = { id, message: question };
        setRunStatus(session, "awaiting_user");
      }
      await publish(run, "codex_activity", "Codex is waiting for your input.");
    });
  }

  if (message?.type === "activity") {
    const activity = activityRow(message.activity);
    if (!activity && typeof message.message !== "string") return;
    clearTimeout(run.connectionTimer);
    return queueUpdate(run, async () => {
      const session = await getSession(run.tabId);
      if (session.runId !== run.runId) return;
      if (!activity) {
        await publish(run, "codex_activity", message.message);
        return;
      }

      if (storeActivity(session, activity)) await publish(run, "codex_activity", activity.label, { activity });
    });
  }

  if (message?.type === "run" && ["completed", "failed", "stopped"].includes(message.status)) {
    if (message.uncertain === true) {
      run.uncertain = true;
      run.reportedUncertainty = true;
    }
    const summary = (typeof message.message === "string" && message.message.trim()) || {
      completed: "Codex finished the browser task.",
      failed: "Codex could not complete the browser task.",
      stopped: "Codex stopped.",
    }[message.status];
    const errorCode = message.status === "failed" && typeof message.errorCode === "string" &&
      /^(?:[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}|-[0-9]{1,6})$/u.test(message.errorCode) ? message.errorCode : undefined;
    return finish(run, message.status, summary, { timeline: message.timeline, errorCode });
  }
}

async function openVerification(run, url, scope) {
  const destination = urlOnOrigin(url, run.origin);
  if (!destination || scope?.origin !== run.origin || !withinPath(destination, scope.pathPrefix) || run.verification) {
    throw new Error("Open verification within the approved site and path.");
  }
  const tab = await chrome.tabs.create({ url, active: true, windowId: run.windowId });
  if (!Number.isInteger(tab.id)) throw new Error("Chrome could not open a fresh verification tab.");
  await replaceSession(tab.id, { ...getEmptySession(tab.id), movedToTabId: run.tabId });
  const session = await getSession(run.tabId);
  if (session.runId === run.runId) {
    session.codexVerificationTabId = tab.id;
    await saveSession(run.tabId, session);
  }
  for (let attempt = 0; attempt < 100 && !run.finished; attempt += 1) {
    const current = await chrome.tabs.get(tab.id);
    const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null);
    if (current.status === "complete" && frame?.documentId && frame.url !== "about:blank") {
      const landing = urlOnOrigin(frame.url, run.origin);
      if (!landing || !withinPath(landing, scope.pathPrefix)) throw new Error("The verification tab navigated outside the approved workflow.");
      const target = { tabId: tab.id, documentId: frame.documentId, currentUrl: frame.url, origin: run.origin };
      target.attachPromise = chrome.debugger.attach({ tabId: tab.id }, "1.3");
      run.verification = target;
      verificationRunsByTab.set(tab.id, run);
      await target.attachPromise;
      const page = await readDebuggerPage(run, target, frame);
      target.frameId = page.frameId;
      return target;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("The fresh verification tab was unavailable.");
}

async function readDebuggerPage(run, target, frame) {
  const debuggee = { tabId: target.tabId };
  await requireDocument(target);
  const [{ targetInfo }, { frameTree }] = await Promise.all([
    chrome.debugger.sendCommand(debuggee, "Target.getTargetInfo"),
    chrome.debugger.sendCommand(debuggee, "Page.getFrameTree"),
  ]);
  const current = await requireDocument(target);
  if (run.finished) throw new Error("The Codex conversation ended.");
  if (!targetInfo?.targetId || targetInfo.type !== "page" || !frameTree?.frame?.id) {
    throw new Error("Chrome did not expose the selected browser page.");
  }
  const url = targetInfo.url || frame.url;
  if (!urlOnOrigin(url, target.origin) || frame.url !== current.url || url !== current.url) {
    throw new Error("Chrome attached to a page outside the selected origin.");
  }
  return { frameId: frameTree.frame.id, target: {
    targetId: targetInfo.targetId,
    type: targetInfo.type,
    url,
    title: targetInfo.title || "",
    browserContextId: targetInfo.browserContextId || run.runId,
  } };
}

function resetExecutionContexts(run) {
  run.contextIds.clear();
  run.utilityScripts.clear();
  run.utilityWorld = undefined;
}

async function resetBrowserJs(run) {
  if (run.hosted || run.verification || run.dispatchedInput || run.uncertain) {
    throw new Error("WebGPT cannot reconnect browser JavaScript on the current binding.");
  }
  const frame = await requireDocument(run);
  const debuggee = { tabId: run.tabId };
  await Promise.all([...run.utilityScripts].map(identifier =>
    chrome.debugger.sendCommand(debuggee, "Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => {})));
  await Promise.all(["Runtime.disable", "Page.disable"].map(method => chrome.debugger.sendCommand(debuggee, method)));
  resetExecutionContexts(run);
  const { frameId, target } = await readDebuggerPage(run, run, await requireDocument(run));
  if (frameId !== run.frameId || frame.documentId !== run.documentId || frame.url !== target.url) {
    throw new Error("The selected browser document changed.");
  }
  return { binding: { tabId: run.tabId, documentId: frame.documentId, url: target.url }, target };
}

async function attachPage(run, frame, goal) {
  if (run.finished) return;
  run.attachPromise = chrome.debugger.attach({ tabId: run.tabId }, "1.3");
  await run.attachPromise;
  if (run.finished) return;
  const page = await readDebuggerPage(run, run, frame);
  run.frameId = page.frameId;
  run.currentUrl = frame.url;
  resetExecutionContexts(run);
  const navigate = (target, scope, execute, options) => performNavigation(run, target, scope, execute, options);
  run.pageRuntime?.close();
  run.pageRuntime = createCodexPageRuntime({
    goal,
    primary: run,
    requireDocument,
    openVerification: (url, scope) => openVerification(run, url, scope),
    performNavigation: navigate,
    frameInspectionDriver: createWorkflowFrameDriver({
      requireDocument,
      sendCommand: (target, method, params) => chrome.debugger.sendCommand({ tabId: target.tabId }, method, params),
    }),
    isStopped: () => run.finished,
  });
  return page.target;
}

async function requireStartupDocument(run, url) {
  if ((await requireDocument(run)).url !== url) throw new Error("The selected page changed before Codex could start.");
}

async function prepareAdapters(run, url, baseUrl, grant) {
  const backendUrl = new URL(baseUrl);
  const registryUrl = URL.parse(grant?.registryUrl, backendUrl);
  if (!registryUrl || registryUrl.origin !== backendUrl.origin || registryUrl.pathname !== "/adapter-registry/resolve" ||
      registryUrl.username || registryUrl.password || registryUrl.search || registryUrl.hash) {
    throw new Error("The backend returned an invalid adapter registry URL.");
  }

  const signal = AbortSignal.any([run.preparingAdapters.signal, AbortSignal.timeout(connectionTimeoutMs)]);
  const binding = { tabId: run.tabId, documentId: run.documentId, url };
  await requireStartupDocument(run, url);
  const adapters = await resolveAndMountAdapters({
    registryUrl: registryUrl.href, credential: grant.credential, hostKind: "chrome", binding, runtimeIdentity, signal,
    async mount(candidate) {
      await requireStartupDocument(run, url);
      signal.throwIfAborted();
      return run.pageRuntime.handle("load_adapter", { candidate, mountOnly: true });
    },
  });
  await requireStartupDocument(run, url);
  signal.throwIfAborted();
  return adapters.map(({ draftId, sha256, reviewedToolSha256 }) => ({ draftId, sha256,
    ...(reviewedToolSha256 && { reviewedToolSha256 }),
  }));
}

async function connect(run, frame, baseUrl, { registryGrant, socketCredential }) {
  if (run.finished) return;
  if (registryGrant !== undefined) run.preparingAdapters = new AbortController();
  const target = await attachPage(run, frame, run.goal);
  if (run.finished) return;
  const preparedAdapters = run.preparingAdapters
    ? await prepareAdapters(run, frame.url, baseUrl, registryGrant) : undefined;
  if (run.finished) return;
  run.socket = new WebSocket(run.socketUrl);
  run.connectionTimer = setTimeout(() => {
    void finish(run, "failed", "The Codex browser service did not respond.");
  }, connectionTimeoutMs);
  function startConversation() {
    if (run.finished) return;
    run.preparingAdapters = undefined;
    try {
      send(run, {
        type: "start",
        runId: run.runId,
        goal: run.goal,
        tabId: run.tabId,
        documentId: run.documentId,
        origin: run.origin,
        userAgent: globalThis.navigator?.userAgent,
        profileId: run.profileId,
        runtimeIdentity,
        target,
        ...(socketCredential && { socketCredential }),
        ...(preparedAdapters !== undefined && { preparedAdapters }),
      });
    } catch {
      void finish(run, "failed", "Could not start the Codex browser run.");
    }
  }
  run.socket.addEventListener("open", () => {
    if (run.finished) return;
    if (preparedAdapters === undefined) return startConversation();
    void requireStartupDocument(run, target.url).then(startConversation, error => {
      void finish(run, "failed", error.message, { reason: "document_changed" });
    });
  });
  run.socket.addEventListener("message", ({ data }) => {
    Promise.resolve().then(() => handleSocketMessage(run, data)).catch(() => {
      void finish(run, "failed", "The Codex browser connection returned an invalid response.");
    });
  });
  run.socket.addEventListener("close", () => {
    void finish(run, "failed", "The connection to the Codex browser service closed.");
  });
  run.socket.addEventListener("error", () => {
    void finish(run, "failed", "Could not connect to the Codex browser service.");
  });
}

async function rebind(run, { messageId, text }) {
  await run.releasingBinding;
  if (run.finished) throw new Error("The Codex conversation ended.");
  const tab = await chrome.tabs.get(run.tabId);
  const frame = await chrome.webNavigation.getFrame({ tabId: run.tabId, frameId: 0 });
  if (!tab?.active || tab.status === "loading" || !frame?.documentId || new URL(frame.url).origin !== run.origin) {
    throw new Error("Open the originally approved origin in the selected tab before reattaching.");
  }
  run.documentId = frame.documentId;
  try {
    const target = await attachPage(run, frame, text);
    if (run.finished || !send(run, {
      type: "rebind", tabId: run.tabId, documentId: run.documentId, origin: run.origin, target,
      userAgent: globalThis.navigator?.userAgent, messageId, text,
    })) {
      throw new Error("The Codex conversation is no longer connected.");
    }
    run.bindingLost = false;
  } catch (error) {
    const attaching = run.attachPromise;
    run.attachPromise = undefined;
    await attaching?.then(() => chrome.debugger.detach({ tabId: run.tabId }).catch(() => {}), () => {});
    throw error;
  }
}

async function profileId(hosted) {
  if (hosted && registryNamespacePattern.test(hostedRegistryNamespace)) return hostedRegistryNamespace;
  const key = hosted ? hostedProfileKey : profileKey;
  if (!profilePromises.has(key)) {
    profilePromises.set(key, (async () => {
      const stored = (await chrome.storage.local.get(key))[key];
      const pattern = hosted ? registryNamespacePattern : /^[a-f0-9-]{36}$/u;
      if (typeof stored === "string" && pattern.test(stored)) return stored;
      const id = hosted
        ? Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("")
        : crypto.randomUUID();
      await chrome.storage.local.set({ [key]: id });
      return id;
    })().catch(error => {
      profilePromises.delete(key);
      throw error;
    }));
  }
  return profilePromises.get(key);
}

export async function preloadHostedRegistry() {
  const baseUrl = await resolveBackendBaseUrl();
  if (!isHostedCodexBackend(baseUrl)) return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const frame = Number.isSafeInteger(tab?.id)
    ? await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null) : null;
  const url = URL.parse(frame?.url);
  let browserContext;
  if (frame?.documentId && url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
    browserContext = { tabId: tab.id, documentId: frame.documentId, url: url.origin + url.pathname,
      runtimeIdentity };
  }
  const response = await fetch(new URL("/adapter-registry/preload", baseUrl).href, {
    method: "POST", redirect: "error", cache: "no-store", credentials: "omit",
    signal: AbortSignal.timeout(connectionTimeoutMs), headers: { "content-type": "application/json" },
    body: JSON.stringify({ host: "chrome", profileId: await profileId(true),
      ...(browserContext ? { browserContext } : { runtimeIdentity }) }),
  });
  if (!response.ok) return;
  const result = await response.json();
  if (result?.ok === true && Array.isArray(result.adapters) && result.adapters.length) {
    await preloadCodexRuntime();
  }
}

async function admitRun(baseUrl, frame, run, signal) {
  const response = await fetch(new URL("/runs/start-command", baseUrl).href, {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      host: "chrome", surface: "browser_dom", goal: run.goal,
      browserContext: { tabId: run.tabId, documentId: frame.documentId, url: frame.url,
        runtimeIdentity, profileId: run.profileId },
    }),
    signal,
  });
  const responseBody = await response.json().catch(() => null);
  const { registryGrant, socketCredential, canInterruptTurn } = responseBody?.command || {};
  if (!response.ok || !responseBody?.ok || responseBody.plannerClient !== "codex" ||
      typeof responseBody.runId !== "string" || !responseBody.runId ||
      responseBody.command?.type !== "attach_chrome" || responseBody.command.path !== "/codex-browser" ||
      (run.hosted && (typeof socketCredential !== "string" || !registryNamespacePattern.test(socketCredential) ||
        typeof registryGrant?.credential !== "string" || !registryNamespacePattern.test(registryGrant.credential)))) {
    throw new Error(responseBody?.error || "The backend did not admit the Chrome Codex run.");
  }
  return { runId: responseBody.runId, registryGrant, canInterruptTurn: canInterruptTurn === true,
    ...(run.hosted && { socketCredential }) };
}

export async function startCodexBrowserRun(tabId, rawGoal, baseUrl) {
  const goal = typeof rawGoal === "string" ? rawGoal.trim() : "";
  if (!goal) throw new Error("Goal is required.");
  const socketUrl = codexBrowserSocketUrl(baseUrl);
  if (!socketUrl) throw new Error("Select a supported WebGPT backend before starting a Codex browser run.");
  if (!Number.isInteger(tabId) || tabId < 0) throw new Error("Select a Chrome tab first.");
  if (runsByTab.has(tabId)) throw new Error("Codex is already using this tab.");

  const [tab, frame] = await Promise.all([
    chrome.tabs.get(tabId),
    chrome.webNavigation.getFrame({ tabId, frameId: 0 }),
  ]);
  await restoreCodexBrowserSession(tabId);
  const previous = await getSession(tabId);
  if (!tab?.active || !frame?.documentId || !/^https?:\/\//u.test(frame.url)) {
    throw new Error("Select an active HTTP or HTTPS page before starting Codex.");
  }
  if (runsByTab.has(tabId) || previous.running || previous.replayRunning || previous.awaitingNavigation) {
    throw new Error("A WebGPT run is already using this tab.");
  }

  const run = {
    tabId,
    windowId: tab.windowId,
    goal,
    socketUrl,
    hosted: isHostedCodexBackend(baseUrl),
    documentId: frame.documentId,
    origin: new URL(frame.url).origin,
    contextIds: new Set(),
    utilityScripts: new Set(),
    pendingEffects: 0,
    uncertain: false,
    writePaused: false,
    updates: Promise.resolve(),
    turnStatus: "connecting",
  };
  runsByTab.set(tabId, run);

  let admission;
  try {
    run.profileId = await profileId(run.hosted);
    admission = await admitRun(baseUrl, frame, run, AbortSignal.timeout(connectionTimeoutMs));
    run.runId = admission.runId;
    run.canInterruptTurn = admission.canInterruptTurn;
    run.turnMessage = { id: `${run.runId}:initial`, confirmed: false };
    await requireDocument(run);
    if (run.finished) throw new Error("The browser run already ended.");
  } catch (error) {
    if (runsByTab.get(tabId) === run) runsByTab.delete(tabId);
    throw error;
  }

  const result = {
    runKind: "codex",
    runId: run.runId,
    running: true,
    codexStatus: "connecting",
  };
  try {
    await queueUpdate(run, async () => {
      await replaceSession(tabId, {
        ...getEmptySession(tabId),
        ...result,
        goal,
        lastKnownUrl: frame.url,
        codexMessages: [{ role: "user", id: `${run.runId}:initial`, text: goal }],
        codexActivity: [],
        codexCanInterrupt: false,
        codexPrompt: null,
      });
      await publish(run, "codex_started", "Connecting Codex to the selected tab.");
    });
  } catch (error) {
    runsByTab.delete(tabId);
    throw error;
  }

  void connect(run, frame, baseUrl, admission).catch(error => {
    void finish(run, "failed", error.message, { reason: "attach_failed" });
  });
  return result;
}

export async function sendCodexChat(tabId, runId, { text, messageId, promptId }) {
  const run = runsByTab.get(tabId);
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!run || run.finished || run.runId !== runId) throw new Error("The Codex conversation is no longer connected.");
  if (!trimmed || text.length > (promptId ? 2000 : 4000) ||
      (!promptId && (typeof messageId !== "string" || !messageId || messageId.length > 128))) {
    throw new Error("Supply one bounded chat message.");
  }

  return queueUpdate(run, async () => {
    const session = await getSession(tabId);
    if (run.finished || session.runId !== runId) throw new Error("The Codex conversation changed.");
    if (run.turnInterrupt) throw new Error(interruptingError);
    if (promptId ? session.codexPrompt?.id !== promptId : !["idle", "paused_read_only"].includes(session.codexStatus)) {
      throw new Error(promptId ? "This prompt is no longer active." : "Wait for Codex before sending another message.");
    }
    const id = promptId ? `answer:${promptId}` : messageId;
    if (session.codexMessages?.some(item => item.role === "user" && item.id === id)) {
      throw new Error("That message has already been sent.");
    }
    if (run.bindingLost && !promptId) {
      await rebind(run, { messageId, text });
      session.codexBindingLost = false;
    } else if (!send(run, promptId ? { type: "answer", promptId, text } : { type: "message", messageId, text })) {
      throw new Error("The Codex conversation is no longer connected.");
    }
    appendMessage(session, { role: "user", id, text });
    if (!promptId) run.turnMessage = { id: messageId, confirmed: false };
    session.codexPrompt = null;
    setRunStatus(session, "running");
    run.turnStatus = "running";
    session.codexCanInterrupt = canInterruptTurn(run);
    await publish(run, "codex_activity", "Codex received your message.");
    return { ok: true, runKind: "codex", runId };
  });
}

export async function interruptCodexTurn(tabId, runId) {
  const run = runsByTab.get(tabId);
  if (!run || run.finished || run.runId !== runId) throw new Error("The Codex conversation is no longer connected.");
  if (!run.canInterruptTurn) throw new Error("This Codex backend does not support interrupting a turn.");
  if (run.turnInterrupt) return run.turnInterrupt.request;
  if (!canInterruptTurn(run)) {
    const session = await getSession(tabId);
    return { ok: true, runKind: "codex", runId, running: session.running, codexStatus: session.codexStatus };
  }

  const interrupt = { messageId: run.turnMessage.id };
  run.turnInterrupt = interrupt;
  run.turnStatus = "stopping";
  interrupt.request = queueUpdate(run, async () => {
    const session = await getSession(tabId);
    if (run.finished || session.runId !== runId) throw new Error("The Codex conversation changed.");
    if (!send(run, { type: "interrupt_turn", messageId: interrupt.messageId })) {
      throw new Error("The connection to the Codex browser service closed.");
    }
    interrupt.timer = setTimeout(() => {
      void finish(run, "failed", "Codex could not confirm the current turn stopped.");
    }, interruptTimeoutMs);
    setRunStatus(session, "stopping");
    session.codexCanInterrupt = false;
    await publish(run, "codex_activity", interruptingError);
    return { ok: true, runKind: "codex", runId, running: true, codexStatus: "stopping" };
  }).catch(async error => {
    await finish(run, "failed", error.message);
    throw error;
  });
  return interrupt.request;
}

export async function stopCodexBrowserRun(tabId) {
  const run = runsByTab.get(tabId);
  if (run) {
    await finish(run, "stopped", "Codex stopped.", { reason: "user_stopped" });
  } else {
    await restoreCodexBrowserSession(tabId);
  }
  const session = await getSession(tabId);
  return {
    ok: true,
    runKind: "codex",
    runId: session.runId,
    running: false,
    codexStatus: session.codexStatus,
  };
}

export async function isCodexBrowserRun(tabId) {
  return runsByTab.has(tabId) || (await getSession(tabId)).runKind === "codex";
}

export async function restoreCodexBrowserSession(tabId) {
  const session = await getSession(tabId);
  if (session.runKind === "codex" && ["connecting", "running", "idle", "awaiting_user", "paused_read_only", "stopping"].includes(session.codexStatus) &&
      !runsByTab.has(tabId)) {
    const message = "The browser connection was interrupted. Start a new run to continue.";
    session.running = false;
    session.codexStatus = "failed";
    session.codexCanInterrupt = false;
    session.codexWritePaused = false;
    session.codexPauseMessage = null;
    session.codexPrompt = null;
    interruptActivities(session);
    session.finalResult = { summary: message };
    await publish(session, "codex_failed", message, { uncertain: true });
  }
}

export async function resetCodexBrowserRun(tabId) {
  const session = await getSession(tabId);
  const runId = runsByTab.get(tabId)?.runId || session.runId;
  await stopCodexBrowserRun(tabId);
  if ((await getSession(tabId)).runId === runId) {
    const childTabId = session.codexVerificationTabId;
    if (Number.isInteger(childTabId) && (await getSession(childTabId)).movedToTabId === tabId) {
      await replaceSession(childTabId, getEmptySession(childTabId));
    }
    await replaceSession(tabId, getEmptySession(tabId));
    await addEvent(tabId, { kind: "session_reset", message: "Session reset." });
  }
  return { ok: true };
}

export function registerCodexBrowserHandlers() {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const run = runsByTab.get(source.tabId);
    if (!run || run.finished || source.sessionId) return;
    if (method === "Inspector.targetCrashed") {
      void finish(run, "failed", "The selected page crashed.", { reason: "target_crashed" });
      return;
    }
    if (run.hosted || run.navigationLease || run.verification) return;
    if (!allowedEvents.has(method) || (params?.frameId && params.frameId !== run.frameId)) return;

    if (method === "Runtime.executionContextCreated") {
      const context = params?.context;
      if (context?.auxData?.frameId !== run.frameId ||
          (context?.auxData?.isDefault !== true && (!run.utilityWorld || context?.name !== run.utilityWorld))) return;
      run.contextIds.add(context.id);
    } else if (method === "Runtime.executionContextDestroyed") {
      if (!run.contextIds.delete(params?.executionContextId)) return;
    } else if (method === "Runtime.executionContextsCleared") {
      run.contextIds.clear();
    }
    try {
      send(run, { type: "cdp_event", method, params });
    } catch {
      void finish(run, "failed", "The connection to the Codex browser service closed.");
    }
  });

  chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
    const run = runsByTab.get(tabId) || verificationRunsByTab.get(tabId);
    if (run) loseBinding(run, reason || "debugger_detached", tabId);
  });

  chrome.webNavigation.onBeforeNavigate.addListener(event => {
    const run = tabEventRun(event.tabId);
    if (run && event.frameId === 0 && !trackedNavigation(run, event)) loseBinding(run, "document_changed");
  });

  chrome.webNavigation.onCommitted.addListener(event => {
    const run = tabEventRun(event.tabId);
    if (!run || event.frameId !== 0 || trackedNavigation(run, event)) return;
    const target = event.tabId === run.tabId ? run : run.verification;
    if (event.documentId && target.documentId !== event.documentId) loseBinding(run, "document_changed");
  });

  function sameDocumentNavigation(event) {
    const run = tabEventRun(event.tabId);
    if (!run || event.frameId !== 0) return;
    const target = event.tabId === run.tabId ? run : run.verification;
    if (target.currentUrl === event.url || trackedNavigation(run, event)) return;
    target.currentUrl = event.url;
    run.pageRuntime?.invalidate({ type: "history" });
    if (run.pendingProof || (run.verification && !run.verificationSettled) || run.preparingAdapters) loseBinding(run, "document_changed");
  }
  chrome.webNavigation.onHistoryStateUpdated.addListener(sameDocumentNavigation);
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(sameDocumentNavigation);

  chrome.tabs.onCreated.addListener(tab => {
    const run = tabEventRun(tab.openerTabId);
    if (run?.navigationLease?.target.tabId === tab.openerTabId) {
      void finish(run, "failed", "The browser action opened an unexpected tab.", { reason: "document_changed" });
    }
  });

  chrome.tabs.onRemoved.addListener(tabId => {
    const run = runsByTab.get(tabId) || verificationRunsByTab.get(tabId);
    if (run) {
      void finish(run, "failed", "The selected tab was closed.", { reason: "target_closed" });
    }
  });
}
