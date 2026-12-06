import { parse } from "acorn";
import {
  BROWSER_SESSION_REVISION as browserSessionRevision, REVIEWED_WORKFLOW_REVISION as reviewedWorkflowRevision,
  createBrowserSession, readScopedCheck, runReviewedHandler, validateReviewedArtifact,
} from "@webgpt-mundhada/page-runtime/browser-session";
import {
  PAGE_RUNTIME_AGGREGATE_ADAPTER_SCRIPT_FILES,
  PAGE_RUNTIME_DIGEST,
  PAGE_RUNTIME_IDENTITY_VERSION,
  PAGE_RUNTIME_PRELUDE_SCRIPT_FILES,
  PAGE_RUNTIME_TAIL_SCRIPT_FILES,
} from "./contentScriptFiles.js";
import {
  assertScopedAdapterSource, validAdapterId, validCapabilityId, validOperationName,
} from "./codexArtifactPolicy.js";
import { accessibleControls, inspectionError, inspectionRequest, inspectVisibleDocument } from "./codexDocumentInspection.js";
import { browserEffectRequest, readBrowserEffect } from "./codexBrowserEffect.js";
import { runScopedBrowserAction, scopedInteractionRequest } from "./codexBrowserInteraction.js";
import { blockedTeachingWrite } from "./codexVerification.js";

export const codexHostTransportVersion = 1;
export const runtimeIdentity = Object.freeze({
  runtimeAbi: "webgpt-page-runtime-iife-v1",
  runtimeVersion: PAGE_RUNTIME_IDENTITY_VERSION,
  runtimeDigest: PAGE_RUNTIME_DIGEST,
});
export const chromeRuntimeIdentity = Object.freeze({ ...runtimeIdentity, browserSessionRevision, reviewedWorkflowRevision });
const FILE_SEPARATOR = "\n;\n";
const MAX_ADAPTER_SOURCE_BYTES = 160_000;
const MAX_SCREENSHOT_BASE64 = 1024 * 1024;
const genericActions = new Set(["click", "fill", "press", "scroll", "wait", "extract", "goto"]);
const layerLoaders = new WeakMap();

class CandidateLoadError extends Error {
  constructor(stage, code, message) {
    super(message);
    this.stage = stage;
    this.code = code;
  }
}

function checkCandidateSource(params) {
  const { source, fieldKeys, adapterId, requiredCapability, requiredToolName } = params || {};
  if (typeof source !== "string" || !source.trim() || source.length > MAX_ADAPTER_SOURCE_BYTES ||
      new TextEncoder().encode(source).length > MAX_ADAPTER_SOURCE_BYTES || !Array.isArray(fieldKeys) ||
      fieldKeys.length > 32 || fieldKeys.some(key => typeof key !== "string" || !key.trim() || key.length > 160)) {
    return { allowed: false, code: "ADAPTER_SOURCE_INVALID", reason: "The candidate needs bounded JavaScript source and field keys." };
  }
  let contract;
  if (adapterId !== undefined || requiredCapability !== undefined || requiredToolName !== undefined) {
    if (!validAdapterId(adapterId) || !validCapabilityId(requiredCapability) || !validOperationName(requiredToolName)) {
      return { allowed: false, code: "ADAPTER_DECLARATION_CONTRACT_INVALID",
        reason: "The adapter contract needs a valid adapter ID, a lowercase dotted capability ID that uses hyphens within segments, and a valid operation name." };
    }
    contract = { adapterId, requiredCapability, requiredToolName };
  }
  try {
    assertScopedAdapterSource(source, parse, fieldKeys, contract);
    return { allowed: true };
  } catch (error) {
    if (["ADAPTER_SOURCE_POLICY_REJECTED", "ADAPTER_SOURCE_SYNTAX_INVALID", "ADAPTER_DECLARATION_INVALID"].includes(error.code)) {
      return { allowed: false, code: error.code, reason: error.message };
    }
    return { allowed: false, code: "ADAPTER_SOURCE_CHECK_FAILED", reason: "Chrome could not check the candidate source." };
  }
}

function sendChromeCommand(target, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId: target.tabId }, method, params);
}

async function readChromeAsset(file) {
  const response = await fetch(chrome.runtime.getURL(file));
  if (!response.ok) throw new Error("The bundled page runtime could not load.");
  return response.text();
}

function getLayerLoader(readAsset) {
  // Share bytes only among runs backed by the same asset reader.
  if (layerLoaders.has(readAsset)) return layerLoaders.get(readAsset);
  const readLayer = async files => (await Promise.all(files.map(file => readAsset(file)))).join(FILE_SEPARATOR);
  let layers;
  let adapters;
  const loader = {
    loadLayers() {
      layers ??= Promise.all([
        readLayer(PAGE_RUNTIME_PRELUDE_SCRIPT_FILES),
        readLayer(PAGE_RUNTIME_TAIL_SCRIPT_FILES),
      ]).catch(error => {
        layers = undefined;
        throw error;
      });
      return layers;
    },
    loadBundledAdapters() {
      adapters ??= readLayer(Object.values(PAGE_RUNTIME_AGGREGATE_ADAPTER_SCRIPT_FILES)).catch(error => {
        adapters = undefined;
        throw error;
      });
      return adapters;
    },
  };
  layerLoaders.set(readAsset, loader);
  return loader;
}

export async function preloadCodexRuntime() {
  await getLayerLoader(readChromeAsset).loadLayers();
}

function inScope(url, scope) {
  const parsed = new URL(url);
  const { origin, pathPrefix } = scope || {};
  return ["http:", "https:"].includes(parsed.protocol) && parsed.origin === origin && !parsed.username && !parsed.password &&
    typeof pathPrefix === "string" && (pathPrefix === "/" ||
      parsed.pathname === pathPrefix || parsed.pathname.startsWith(pathPrefix + "/"));
}

async function validateCandidate(candidate, url, acceptance) {
  if (!candidate?.reviewedTool || candidate.browserSessionRevision !== browserSessionRevision) {
    throw new CandidateLoadError("validation", "ADAPTER_REVIEW_REQUIRED",
      "The adapter requires a compatible reviewed tool declaration.");
  }
  if (!Object.entries(runtimeIdentity).every(([key, value]) => candidate[key] === value) ||
      !inScope(url, candidate) ||
      !validCapabilityId(candidate.requiredCapability) ||
      !validOperationName(candidate.requiredToolName) ||
      !validAdapterId(candidate.adapterId) ||
      !/^draft_[a-f0-9-]{36}$/u.test(candidate.draftId || "") ||
      !/^[a-f0-9]{64}$/u.test(candidate.sha256 || "") ||
      typeof candidate.source !== "string" || !candidate.source.trim() ||
      !Array.isArray(candidate.allowedTools) || !candidate.allowedTools.includes(candidate.requiredToolName) ||
      candidate.allowedTools.some(name => !validOperationName(name) || genericActions.has(name)) ||
      !Array.isArray(candidate.allowedEffects) || candidate.allowedEffects.some(effect => !["read", "write"].includes(effect))) {
    throw new CandidateLoadError("validation", "ADAPTER_BINDING_INVALID",
      "The reviewed adapter does not match the required Chrome runtime, document scope, or tool metadata.");
  }
  const bytes = new TextEncoder().encode(candidate.source);
  if (bytes.length > MAX_ADAPTER_SOURCE_BYTES) {
    throw new CandidateLoadError("validation", "ADAPTER_SOURCE_INVALID", "The adapter exceeds the source limit.");
  }
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const actual = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  if (actual !== candidate.sha256) {
    throw new CandidateLoadError("validation", "ADAPTER_SHA_MISMATCH", "The adapter source changed after review.");
  }
  if (!await validateReviewedArtifact(candidate)) {
    throw new CandidateLoadError("validation", "ADAPTER_REVIEW_MISMATCH", "The tool contract does not match the reviewed source.");
  }
  if (acceptance && (acceptance.toolName !== candidate.requiredToolName ||
      acceptance.requiredCapability !== candidate.requiredCapability)) {
    throw new CandidateLoadError("validation", "ADAPTER_ACCEPTANCE_INVALID", "The verification input belongs to a different reviewed tool.");
  }
  const { reviewedTool } = candidate;
  const checks = reviewedTool.workflow?.stages.flatMap(stage => [...stage.checks, ...(stage.controls || [])]) ?? reviewedTool.checks;
  const policy = checkCandidateSource({ source: candidate.source,
    fieldKeys: [...new Set(checks.map(check => check.fieldKey))],
    adapterId: candidate.adapterId, requiredCapability: candidate.requiredCapability, requiredToolName: candidate.requiredToolName,
  });
  if (!policy.allowed) throw new CandidateLoadError("validation", policy.code, policy.reason);
}

export async function resolveAndMountAdapters({
  registryUrl, registryId, credential, hostKind, binding, runtimeIdentity: boundIdentity, signal, mount,
}) {
  const endpoint = URL.canParse(registryUrl) ? new URL(registryUrl) : null;
  const page = URL.canParse(binding?.url) ? new URL(binding.url) : null;
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint?.hostname);
  if (!endpoint || !(endpoint.protocol === "https:" || endpoint.protocol === "http:" && loopback) ||
      endpoint.pathname !== "/adapter-registry/resolve" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || typeof credential !== "string" || !credential || /\s/u.test(credential)) {
    throw new Error("The WebGPT adapter registry connection is invalid.");
  }
  if (hostKind !== "chrome" || !page || !["http:", "https:"].includes(page.protocol) ||
      page.username || page.password || (binding.origin !== undefined && page.origin !== binding.origin) ||
      !Number.isSafeInteger(binding.tabId) || binding.tabId < 0 ||
      typeof binding.documentId !== "string" || !binding.documentId ||
      !Object.entries(chromeRuntimeIdentity).every(([field, value]) => boundIdentity?.[field] === value) ||
      typeof mount !== "function") {
    throw new Error("The WebGPT adapter registry requires a bound browser document and runtime.");
  }

  const requestSignal = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  const { tabId, documentId, url } = binding;
  let response;
  let body;
  try {
    response = await fetch(endpoint, {
      method: "POST", redirect: "error", cache: "no-store", credentials: "omit", signal: requestSignal,
      headers: { "content-type": "application/json", authorization: `Bearer ${credential}`,
        ...(registryId && { "x-webgpt-registry-id": registryId }) },
      body: JSON.stringify({ host: hostKind, browserContext: { tabId, documentId, url,
        runtimeIdentity: chromeRuntimeIdentity } }),
    });
    if (response.ok) body = await response.json();
  } catch {
    signal?.throwIfAborted();
    // Fetch errors can include connection details.
  }
  if (body?.ok !== true || !Array.isArray(body.adapters)) {
    throw new Error("The WebGPT adapter registry did not return approved adapters.");
  }

  const ids = new Set();
  const tools = new Set();
  for (const candidate of body.adapters) {
    signal?.throwIfAborted();
    await validateCandidate(candidate, page.href);
    if (ids.has(candidate.adapterId) || tools.has(candidate.requiredToolName)) {
      throw new Error("The WebGPT adapter registry returned an incompatible adapter scope.");
    }
    ids.add(candidate.adapterId);
    tools.add(candidate.requiredToolName);
  }

  for (const candidate of body.adapters) {
    signal?.throwIfAborted();
    const receipt = await mount(candidate);
    if (receipt?.mounted !== true || receipt.adapterSha256 !== candidate.sha256) {
      throw new Error("The WebGPT browser did not confirm the approved adapter mount.");
    }
  }
  signal?.throwIfAborted();
  return body.adapters;
}

function scopedObservation(state, tools, adapterIds) {
  return {
    ...state, connectorTools: tools,
    ...(adapterIds.length && { adapterInfo: { ...state.adapterInfo, activeAdapterIds: adapterIds } }),
  };
}

function verificationReceipt(candidate, evidence) {
  return {
    ...evidence, sha256: candidate.sha256, toolName: candidate.requiredToolName,
    passed: evidence.status === "passed",
    observed: evidence.observed || evidence.reason || evidence.checks.map(check => `${check.kind}: ${check.passed ? "passed" : "failed"}`).join(", "),
    ...(evidence.status === "uncertain" && { uncertain: true }),
  };
}

function sameJson(left, right) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameJson(left[key], right[key]));
}

function sameReviewedArtifact(left, right) {
  return Boolean(left && right && ["draftId", "sha256", "reviewedToolSha256"].every(key => left[key] === right[key]));
}

function linkScope(destination, navigation) {
  return navigation.transitions?.some(rule => rule.toUrl ? rule.toUrl === destination.href
    : inScope(destination.href, { origin: navigation.origin, pathPrefix: rule.toPathPrefix }));
}

// Synchronous dispatch lets the execution receipt arrive before Chrome tears
// down the old JavaScript world.
function dispatchNavigation(state, action, navigation) {
  const result = (error, code) => ({
    ok: !error, results: [{ action: { type: action.type, targetId: action.targetId },
      result: { ok: !error, ...(code && { code }) } }],
    ...(error && { error }),
  });
  const permitted = href => {
    const url = new URL(href, location.href);
    return ["http:", "https:"].includes(url.protocol) && url.origin === navigation.origin && !url.username && !url.password &&
      (navigation.mode === "exploration" || navigation.transitions.some(rule => rule.toUrl ? rule.toUrl === url.href
        : rule.toPathPrefix === "/" || url.pathname === rule.toPathPrefix || url.pathname.startsWith(rule.toPathPrefix + "/")));
  };
  if (action.type === "goto") {
    if (navigation.mode === "exploration" || !permitted(action.url)) {
      return result("The destination is outside the approved transition.", "BROWSER_NAVIGATION_DESTINATION_OUT_OF_SCOPE");
    }
    location.assign(action.url);
    return result();
  }
  const matches = state.controls.filter(control => control.id === action.targetId);
  if (matches.length !== 1 || !matches[0].selector || matches[0].visible === false || matches[0].enabled === false) {
    return result("The navigation control is unavailable.", "BROWSER_NAVIGATION_CONTROL_UNAVAILABLE");
  }
  const elements = document.querySelectorAll(matches[0].selector);
  const element = elements[0];
  const anchor = element?.closest("a");
  const anchorTarget = anchor?.getAttribute("target") || document.querySelector("base[target]")?.getAttribute("target");
  if (elements.length !== 1 || !(element instanceof HTMLElement) || !element.getClientRects().length ||
      getComputedStyle(element).visibility !== "visible" || element.closest('[inert],[aria-disabled="true"]') ||
      (anchor && (!anchor.hasAttribute("href") || !permitted(anchor.href) ||
        anchor.hasAttribute("download") || (anchorTarget && anchorTarget.toLowerCase() !== "_self"))) ||
      (element instanceof HTMLButtonElement && (element.disabled || (element.form && element.type !== "button"))) ||
      element instanceof HTMLInputElement || /(?:^|\b)(?:submit|send|publish|pay|delete)(?:\b|$)/iu.test(
        [matches[0].label, matches[0].ariaLabel, element.textContent].join(" "))) {
    return result("The navigation control is outside the approved transition.", "BROWSER_NAVIGATION_CONTROL_RESTRICTED");
  }
  element.click();
  return result();
}

export function createCodexPageRuntime({
  goal, primary, requireDocument, openVerification, performNavigation, isStopped,
  sendCommand = sendChromeCommand, readAsset = readChromeAsset, frameInspectionDriver,
}) {
  const { loadLayers, loadBundledAdapters } = getLayerLoader(readAsset);
  let current = primary;
  let currentGoal = goal;
  let teaching = false;
  let preview;
  let previewOperationId;
  let fresh;
  let verifiedFresh;
  const targets = new WeakMap();
  const definitions = new WeakMap();
  const reviewedAttempts = new Map();
  const witnessSalt = crypto.randomUUID();
  const browserSession = createBrowserSession();
  const hostRuntimeIdentity = frameInspectionDriver ? chromeRuntimeIdentity : runtimeIdentity;

  function local(target) {
    const cached = targets.get(target);
    if (cached?.documentId === target.documentId) return cached;
    const state = { documentId: target.documentId };
    targets.set(target, state);
    return state;
  }

  function loadedDefinitions(target) {
    if (!definitions.has(target)) definitions.set(target, new Map());
    return definitions.get(target);
  }

  async function checkDocument(target) {
    if (isStopped()) throw new Error("The Codex browser run ended.");
    return requireDocument(target);
  }

  async function readBinding(target) {
    const { documentId, url } = await checkDocument(target);
    const binding = { tabId: target.tabId, documentId, url };
    browserSession.synchronize(binding);
    return binding;
  }

  function reviewedDefinitions(target, url) {
    return [...loadedDefinitions(target).values()].filter(definition =>
      (!teaching || fresh?.definition === definition) && inScope(url, definition.candidate));
  }

  function reviewedCatalog(definitions) {
    return definitions.map(({ candidate }) => {
      const { name, description, inputSchema } = candidate.reviewedTool;
      return { name, description, inputSchema, sha256: candidate.sha256, draftId: candidate.draftId,
        reviewedToolSha256: candidate.reviewedToolSha256 };
    });
  }

  async function makeWorld(target) {
    await checkDocument(target);
    const { executionContextId } = await sendCommand(target, "Page.createIsolatedWorld", {
      frameId: target.frameId,
      worldName: `webgpt-codex-host-${crypto.randomUUID()}`,
      grantUniveralAccess: false,
    });
    if (!Number.isInteger(executionContextId)) throw new Error("Chrome did not create the page-runtime world.");
    await checkDocument(target);
    return executionContextId;
  }

  async function evaluate(target, contextId, expression, navigating = false) {
    await checkDocument(target);
    const result = await sendCommand(target, "Runtime.evaluate", {
      contextId, expression, returnByValue: true, awaitPromise: true, timeout: 5_000,
    });
    if (!navigating) await checkDocument(target);
    if (!result || result.exceptionDetails) throw new Error("The extension-owned page runtime failed.");
    return result.result?.value;
  }

  async function evaluateScopedTool(target, run, cleanup) {
    let timer;
    let timedOut = false;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("The reviewed tool exceeded its browser execution deadline."));
      }, 10_000);
    });
    try {
      // Runtime.evaluate's own timeout covers synchronous execution. The
      // extension timer also covers a handler suspended on a promise.
      return await Promise.race([run(), deadline]);
    } catch (error) {
      clearTimeout(timer);
      if (timedOut) {
        await checkDocument(target).then(() => sendCommand(target, "Runtime.terminateExecution")).catch(() => {});
      }
      await cleanup().catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function captureScreenshot() {
    const target = current;
    const before = await checkDocument(target);
    const sameDocument = frame => before.documentId === frame.documentId && before.url === frame.url;
    const capture = quality => sendCommand(target, "Page.captureScreenshot", {
      format: "jpeg", quality, fromSurface: true, captureBeyondViewport: false,
    });
    let { data } = await capture(55);
    if (typeof data === "string" && data.length > MAX_SCREENSHOT_BASE64) {
      if (!sameDocument(await checkDocument(target))) throw new Error("The selected browser document changed.");
      ({ data } = await capture(25));
    }
    if (!sameDocument(await checkDocument(target))) throw new Error("The selected browser document changed.");
    if (typeof data !== "string" || !data || data.length > MAX_SCREENSHOT_BASE64) {
      throw new Error("Chrome did not return a bounded browser screenshot.");
    }
    return { data, mimeType: "image/jpeg" };
  }

  async function inspectDocument(params) {
    const options = inspectionRequest(params);
    const target = current;
    const stale = () => inspectionError("BROWSER_INSPECTION_DOCUMENT_STALE", "The selected browser document changed during inspection.");
    const before = await checkDocument(target).catch(() => { throw stale(); });
    const storage = local(target);
    const saved = storage.observation;
    const binding = { tabId: target.tabId, documentId: before.documentId, url: before.url };
    const { framePath = [], shadowHosts = [] } = options;
    const unavailableFrame = () => inspectionError("BROWSER_INSPECTION_FRAME_UNAVAILABLE", "The requested same-origin frame is unavailable.");
    if (framePath.length && !frameInspectionDriver) throw unavailableFrame();
    const scoped = framePath.length > 0 || shadowHosts.length > 0;
    const compatible = !scoped && saved?.binding.documentId === binding.documentId && saved.binding.url === binding.url;
    const controls = compatible ? (saved.state.controls || []).flatMap(({ id, selector, visible, enabled }) =>
      typeof id === "string" && typeof selector === "string" && selector.length <= 1_000 && visible !== false && enabled !== false
        ? [{ id, selector }] : []) : [];
    const resolveFrame = () => frameInspectionDriver.resolveFrame(target, framePath).catch(error => {
      throw error.code === "FRAME_DOCUMENT_STALE" ? stale() : unavailableFrame();
    });
    const frame = framePath.length ? await resolveFrame() : undefined;
    const expression = `(${inspectVisibleDocument})(${JSON.stringify({ ...options, controls })})`;
    let inspection;
    try {
      if (frame) {
        inspection = await frameInspectionDriver.evaluate(target, frame, expression);
      } else {
        storage.inspectionWorld ??= makeWorld(target);
        inspection = await evaluate(target, await storage.inspectionWorld, expression);
      }
    } catch (error) {
      storage.inspectionWorld = undefined;
      if (error.code === "FRAME_DOCUMENT_STALE") throw stale();
      const code = "BROWSER_INSPECTION_DOM_UNAVAILABLE";
      if (!options.accessibility) throw inspectionError(code, "Chrome could not read the requested DOM scope.");
      inspection = { elements: [], examined: 0, truncated: false, documentInspectionUnavailable: true, documentInspectionCode: code };
    }
    if (inspection?.invalidSelector) throw inspectionError("BROWSER_INSPECTION_INVALID_SELECTOR", "The document inspection CSS selector is invalid.");
    if (inspection?.shadowScopeUnavailable) throw inspectionError("BROWSER_INSPECTION_SHADOW_UNAVAILABLE", "The requested open shadow root is unavailable.");
    if (!Array.isArray(inspection?.elements)) throw inspectionError("BROWSER_INSPECTION_DOM_UNAVAILABLE", "Chrome could not read the requested DOM scope.");
    if (options.accessibility) {
      try {
        const { nodes } = await sendCommand(target, "Accessibility.getFullAXTree", { frameId: frame?.frameId ?? target.frameId });
        if (!Array.isArray(nodes)) throw new Error("Chrome did not return an accessibility tree.");
        inspection.accessibility = accessibleControls(nodes, options.query, options.limit);
      } catch {
        inspection.accessibilityUnavailable = true;
      }
    }
    const after = await checkDocument(target).catch(() => { throw stale(); });
    if (target !== current || after.documentId !== binding.documentId || after.url !== binding.url) {
      throw stale();
    }
    if (frame && options.accessibility) {
      const checked = await resolveFrame();
      if (!["frameId", "loaderId", "url"].every(key => checked[key] === frame[key])) {
        throw stale();
      }
    }
    if (compatible) binding.observationId = saved.binding.observationId;
    return { binding, ...(scoped && { scope: { framePath, shadowHosts } }),
      ...(frame && { scopeBinding: { frameId: frame.frameId, loaderId: frame.loaderId } }), ...inspection };
  }

  async function inspectBrowserEffect(params) {
    const checks = browserEffectRequest(params);
    const target = current;
    const binding = await readBinding(target);
    const matches = other => ["tabId", "documentId", "url"].every(key => other?.[key] === binding[key]);
    if (target !== primary || !matches(params.binding)) {
      throw new Error("The browser effect inspection targets a different browser document.");
    }
    const storage = local(target);
    const frames = new Map();
    const results = [];
    for (const { framePath, ...check } of checks) {
      const expression = `(${readBrowserEffect})(${JSON.stringify(check)},${JSON.stringify(witnessSalt)},(${readScopedCheck}))`;
      let frame;
      try {
        if (framePath.length) {
          const key = JSON.stringify(framePath);
          if (!frames.has(key)) frames.set(key, await frameInspectionDriver.resolveFrame(target, framePath, "browser-effect"));
          frame = frames.get(key);
        }
        const reading = frame ? await frameInspectionDriver.evaluate(target, frame, expression)
          : await evaluate(target, await (storage.effectWorld ??= makeWorld(target)), expression);
        const scopeBinding = frame && { frameId: frame.frameId, loaderId: frame.loaderId, url: frame.url };
        results.push(reading?.present ? { ...reading, ...(scopeBinding && { scopeBinding }) } : { present: false });
      } catch {
        if (!framePath.length) storage.effectWorld = undefined;
        results.push({ present: false });
      }
    }
    for (const frame of frames.values()) await frameInspectionDriver.requireBinding(target, frame);
    if (target !== current || !matches(await readBinding(target))) {
      throw new Error("The browser document changed during effect inspection.");
    }
    return { operationId: params.operationId, binding, checks: results };
  }

  async function mount(target, source, label) {
    const [prelude, tail] = await loadLayers();
    const contextId = await makeWorld(target);
    const script = [prelude, ...(source ? [source] : []), tail, "void 0"].join(FILE_SEPARATOR);
    await evaluate(target, contextId, `${script}\n//# sourceURL=webgpt-codex://runtime/${label}.js`);
    return contextId;
  }

  function reviewedDriver(target, definition) {
    const { candidate } = definition;
    if (!frameInspectionDriver) throw new Error("The reviewed tool needs a frame-aware browser host.");
    const driver = frameInspectionDriver;
    const frameVersion = `candidate-${candidate.sha256}-${candidate.reviewedToolSha256}`;
    let landingTarget;
    return {
      readBinding: () => readBinding(target),
      resolveFrame: (framePath, realm) => driver.resolveFrame(target, framePath, realm === "execution" ? frameVersion : realm),
      readCheck: (frame, check, salt) => driver.evaluate(target, frame, `(${readScopedCheck})(${JSON.stringify(check)},${JSON.stringify(salt)})`),
      async invoke(frame, { artifact, tool, input, checks, navigation, navigating, workflow }) {
        const [prelude, tail] = await loadLayers();
        const action = { ...input, type: tool.name };
        const expression = `(() => {
          ${[prelude, artifact.source, tail].join(FILE_SEPARATOR)}
          const exposes = globalThis.WebGPTContentAdapters.getAdapterProvides(${JSON.stringify(candidate.adapterId)});
          const tools = globalThis.WebGPTConnectorTools.list();
          if (exposes?.[${JSON.stringify(candidate.requiredCapability)}] !== ${JSON.stringify(tool.name)} ||
              !tools.includes(${JSON.stringify(tool.name)}) || tools.some(name => !${JSON.stringify(candidate.allowedTools)}.includes(name))) {
            return { ok: false, writes: [], attempts: 0, dispatched: false, code: "ADAPTER_ROUTE_MISMATCH" };
          }
          return (${runReviewedHandler})(${JSON.stringify({ action, tool, checks, navigation, workflow })});
        })()`;
        return evaluateScopedTool(target, () => driver.evaluate(target, frame, expression, { navigating }),
          () => driver.evaluate(target, frame, "globalThis.__webgptCloseScopedTool?.()"));
      },
      async navigate(navigation, binding, dispatch) {
        const outcome = await executeBound(target, { ...navigation.from, ...binding }, navigation, dispatch, { reviewed: true });
        if (outcome.target) landingTarget = outcome.target;
        else if (landingTarget && outcome.navigation) landingTarget = { ...landingTarget, url: outcome.navigation.to.url };
        return outcome;
      },
      landingTarget: () => landingTarget,
      project: () => observe(target),
    };
  }

  async function runReviewed(target, definition, input, params, phase) {
    if (params.navigation?.mode !== undefined) {
      throw new CandidateLoadError("preconditions", "BROWSER_NAVIGATION_UNAVAILABLE",
        "Reviewed tools require their approved navigation transitions.");
    }
    const { candidate, acceptance } = definition;
    const verifying = phase === "preview" || fresh?.definition === definition;
    const driver = reviewedDriver(target, definition);
    local(target).observation = null;
    const proof = await browserSession.invokeReviewedTool({
      artifact: candidate, input, operationId: params.operationId, expectedBinding: params.binding,
      authority: { mode: verifying ? "preview" : "active", sha256: candidate.sha256,
        reviewedToolSha256: candidate.reviewedToolSha256,
        ...(verifying && { input: acceptance.input, choiceIds: acceptance.choiceIds }) },
      navigation: params.navigation, driver,
    });
    if (proof.status === "uncertain" && typeof params.operationId === "string") {
      reviewedAttempts.set(params.operationId, { target, definition, phase });
    } else if (proof.ok) {
      reviewedAttempts.delete(params.operationId);
    }
    return { proof, target: driver.landingTarget() };
  }

  function reviewedReceipt(candidate, proof) {
    return verificationReceipt(candidate, {
      status: proof.status === "verified" ? "passed" : proof.status === "uncertain" ? "uncertain" : "failed",
      checks: proof.checks || [], reason: proof.code,
      ...(proof.workflow && { workflow: proof.workflow }),
      ...(proof.failedStage && { failedStage: proof.failedStage }),
      ...(proof.status === "blocked" && { stage: "preconditions", code: proof.code }),
      browserSessionRevision, reviewedToolSha256: candidate.reviewedToolSha256,
    });
  }

  function reviewedOutput(proof, target) {
    return {
      ...(proof.browserBinding?.documentId && { binding: proof.browserBinding }), runtimeIdentity: hostRuntimeIdentity,
      ...(proof.observation || {}),
      ...(proof.navigation && { navigation: proof.navigation }),
      ...(proof.workflow && { workflow: proof.workflow }),
      ...(target && { target }),
      ...(proof.postObservationUnavailable && { postObservationUnavailable: true }),
    };
  }

  function reviewedExecution(candidate, proof, operationId) {
    return {
      ok: proof.ok, uncertain: proof.status === "uncertain", checks: proof.checks,
      browserSessionRevision, adapterSha256: candidate.sha256, reviewedToolSha256: candidate.reviewedToolSha256,
      ...(proof.status === "uncertain" && typeof operationId === "string" && { recoveryId: operationId }),
      ...(proof.code && { code: proof.code }),
      ...(["needs_input", "needs_recovery"].includes(proof.status) &&
        { status: proof.status, continuationId: proof.continuationId }),
      ...(proof.choices && { choices: proof.choices }),
      ...(proof.failedStage && { failedStage: proof.failedStage }),
      ...(proof.nextStage && { nextStage: proof.nextStage }),
      results: [{ action: { type: candidate.requiredToolName }, result: { ok: proof.ok,
        ...(proof.code && { code: proof.code }), ...(proof.data?.length && { data: proof.data }),
      } }],
    };
  }

  async function reviewedAction(target, params, live) {
    const scoped = reviewedDefinitions(target, live.url);
    const actions = params.actions;
    const definitions = scoped.filter(({ candidate }) => actions.some(action => candidate.requiredToolName === action?.type));
    if (!definitions.length && !params.reviewedArtifact) return null;
    const definition = definitions[0];
    if (actions.length !== 1 || definitions.length > 1) {
      throw new Error("A reviewed adapter tool runs in its own action batch.");
    }
    if (!definition || params.reviewedArtifact && !sameReviewedArtifact(definition.candidate, params.reviewedArtifact)) {
      throw new Error("The requested reviewed tool is unavailable in this browser document.");
    }
    const { candidate } = definition;
    const { type: _type, ...input } = actions[0];
    if (fresh && (fresh.definition !== definition || !sameJson(input, fresh.acceptance.input) ||
        fresh.reviewedEffect && fresh.reviewedEffect.operationId !== params.operationId)) {
      throw new Error("Fresh verification must repeat the exact approved candidate action once.");
    }
    const { proof, target: landing } = await runReviewed(target, definition, input, { ...params, binding: params.binding ?? live }, "action");
    if (fresh && proof.status === "verified") fresh.reviewedEffect = { operationId: params.operationId };
    return { ...reviewedOutput(proof, landing), execution: reviewedExecution(candidate, proof, params.operationId) };
  }

  async function observe(target = current) {
    const storage = local(target);
    const { url, documentId } = await checkDocument(target);
    if (teaching) storage.teachingWorld ||= mount(target, null, "teaching");
    else storage.baseWorld ||= (async () => mount(target, await loadBundledAdapters(), "bundled"))();
    const contextId = await (teaching ? storage.teachingWorld : storage.baseWorld);
    const baseState = await evaluate(target, contextId, `(() => {
      const state = globalThis.WebGPTExtractState(${JSON.stringify({ goal: currentGoal, step: 1 })});
      const routes = globalThis.WebGPTContentAdapters.getPrivateToolRoutes();
      state.connectorTools = (state.connectorTools || []).filter(tool => {
        const route = routes[tool.name];
        return globalThis.WebGPTConnectorTools.has(tool.name) &&
          (!route || (route.realm === "page" && route.requiresAuthorization !== true));
      });
      return state;
    })()`);
    const definitions = reviewedDefinitions(target, url);
    const mountedTools = reviewedCatalog(definitions);
    const names = new Set(mountedTools.map(({ name }) => name));
    if (names.size !== mountedTools.length) throw new Error("Two verified adapters expose the same tool name.");
    const adapterIds = [...(baseState.adapterInfo?.activeAdapterIds || []), ...definitions.map(({ candidate }) => candidate.adapterId)];
    const connectorTools = new Map((baseState.connectorTools || []).map(tool => [tool.name, tool]));
    for (const { name, description, inputSchema } of mountedTools) {
      connectorTools.set(name, { name, description, parameters: inputSchema });
    }
    const after = await checkDocument(target);
    if (after.url !== url) throw new Error("The browser location changed during observation.");
    const binding = { tabId: target.tabId, documentId, url, observationId: crypto.randomUUID() };
    const state = scopedObservation(baseState, [...connectorTools.values()], [...new Set(adapterIds)]);
    storage.observation = { state, binding, contextId, names };
    browserSession.rememberObservation(binding);
    return { state, binding, runtimeIdentity: hostRuntimeIdentity, mountedTools };
  }

  async function executeBound(target, from, navigation, dispatch, { reviewed = false } = {}) {
    if (!navigation) return { result: await dispatch(false) };
    if (navigation.origin !== target.origin || typeof performNavigation !== "function" ||
        !(navigation.mode === "exploration" ? !reviewed : navigation.transitions?.length)) {
      throw new Error("The operation has no approved browser transition.");
    }
    const result = await performNavigation(target, { ...navigation, from }, () => dispatch(true), { reviewed });
    return result;
  }

  async function interactBrowser(params) {
    const target = current;
    if (target !== primary || fresh || browserSession.hasUncertainWrite) {
      throw new Error("The current browser state does not allow an independent action.");
    }
    const action = scopedInteractionRequest(params.action);
    const { navigation, protectedFields = [] } = params;
    const binding = await readBinding(target);
    const matchesBinding = other => ["tabId", "documentId", "url"].every(key => other?.[key] === binding[key]);
    if (!matchesBinding(params.binding)) throw new Error("The scoped action targets a different browser document.");
    if (Boolean(navigation) !== (action.expectNavigation === true) || navigation &&
        (navigation.mode !== "exploration" || !matchesBinding(navigation.from) || navigation.origin !== target.origin ||
          navigation.transitions !== undefined || typeof navigation.from.observationId !== "string" || !navigation.from.observationId)) {
      throw new Error("The scoped action has no matching live navigation approval.");
    }
    if (!Array.isArray(protectedFields) || protectedFields.length > 32 ||
        protectedFields.some(selector => typeof selector !== "string" || !selector.trim() || selector.length > 1200)) {
      throw new Error("The teaching run has invalid protected verification fields.");
    }
    const receipt = (actionResult, resultBinding = binding) => ({
      binding: resultBinding, runtimeIdentity: hostRuntimeIdentity,
      execution: { ok: actionResult.ok === true, ...actionResult, results: [{ action: { type: action.type }, result: actionResult }] },
    });

    const storage = local(target);
    let frame;
    let contextId;
    try {
      if (action.framePath.length) {
        frame = await frameInspectionDriver.resolveFrame(target, action.framePath);
      } else {
        storage.inspectionWorld ??= makeWorld(target);
        contextId = await storage.inspectionWorld;
      }
    } catch (error) {
      storage.inspectionWorld = undefined;
      return receipt({ ok: false, code: error.code === "FRAME_DOCUMENT_STALE" ? "BROWSER_INTERACTION_DOCUMENT_STALE" :
        "BROWSER_INTERACTION_SCOPE_UNAVAILABLE" });
    }

    storage.observation = null;
    browserSession.invalidate();
    const expression = `(${runScopedBrowserAction})(${JSON.stringify({
      action, expectedUrl: frame?.url ?? binding.url, origin: target.origin, protectedFields,
    })})`;
    try {
      const outcome = await executeBound(target, navigation?.from ?? binding, navigation, navigating => frame
        ? frameInspectionDriver.evaluate(target, frame, expression, { navigating })
        : evaluate(target, contextId, expression, navigating));
      const live = await readBinding(target);
      const actionResult = outcome.confirmedNavigation ? { ok: true } : outcome.result;
      if (typeof actionResult?.ok !== "boolean") throw new Error("Chrome returned no action result.");
      let targetResolution;
      if (actionResult.code === "BROWSER_INTERACTION_TARGET_AMBIGUOUS" && matchesBinding(live)) {
        const { selector, framePath, shadowHosts } = action;
        const inspection = await inspectDocument({ selector, framePath, shadowHosts, limit: 8 }).catch(() => null);
        if (inspection && matchesBinding(inspection.binding)) {
          targetResolution = {
            selectorMatchCount: inspection.selectorMatchCount, truncated: inspection.truncated,
            candidates: inspection.elements.filter(element => typeof element.selector === "string" && !element.disabled)
              .map(({ selector, selectorKind, tag, role, name, context, inViewport }) =>
                ({ selector, selectorKind, tag, role, name, context, inViewport, framePath, shadowHosts })),
          };
        }
      }
      return { ...receipt(actionResult, live), ...(targetResolution && { targetResolution }),
        ...(outcome.navigation && { navigation: outcome.navigation }),
        ...(outcome.target && { target: outcome.target }) };
    } catch {
      return receipt({ ok: false, uncertain: true, code: "BROWSER_ACTION_RECEIPT_UNAVAILABLE" });
    }
  }

  async function recoverVerification(operationId) {
    const unknown = { recoveryId: operationId, status: "unknown", checks: [] };
    const reviewed = reviewedAttempts.get(operationId);
    if (reviewed?.target === current) {
      const proof = await browserSession.recover(operationId);
      if (!proof?.ok) return { ...unknown, checks: proof?.checks || [] };
      const { definition, phase } = reviewed;
      const { candidate } = definition;
      reviewedAttempts.delete(operationId);
      if (phase === "preview" && proof.status === "verified") {
        preview = definition;
        previewOperationId = operationId;
      }
      if (phase === "action" && fresh?.definition === definition && proof.status === "verified") fresh.reviewedEffect = { operationId };
      return { ...reviewedOutput(proof), status: "confirmed", checks: proof.checks, recoveryId: operationId,
        ...(phase === "preview" ? { verification: reviewedReceipt(candidate, proof) } :
          { execution: reviewedExecution(candidate, proof, operationId) }),
      };
    }
    return unknown;
  }

  async function runOrdinary(target, observation, actions, navigation) {
    if (fresh) throw new Error("Fresh verification requires the approved named adapter action.");
    const available = new Set((observation.state.connectorTools || [])
      .filter(tool => !observation.names.has(tool.name)).map(tool => tool.name));
    for (const action of actions) {
      if (!action || typeof action !== "object" || Array.isArray(action) ||
          Object.hasOwn(action, "executor") || Object.hasOwn(action, "__webgptAuthorizationToken") ||
          (!genericActions.has(action.type) && !available.has(action.type))) {
        throw new Error("The action has no executable route in this observation.");
      }
      if (action.type === "goto") {
        const destination = new URL(action.url, observation.binding.url);
        if (!navigation || destination.origin !== target.origin || !linkScope(destination, navigation)) {
          throw new Error("Navigation must stay within the reviewed workflow.");
        }
      }
    }
    const last = actions.at(-1);
    const exploring = navigation?.mode === "exploration";
    if (exploring) {
      const { tabId, url, documentId, observationId } = observation.binding;
      const from = navigation.from;
      if (!teaching || target !== primary || navigation.origin !== target.origin || navigation.transitions !== undefined ||
          from?.url !== url || from.documentId !== documentId || from.observationId !== observationId ||
          (from.tabId !== undefined && from.tabId !== tabId) ||
          last.type !== "click" || last.expectNavigation !== true) {
        throw new Error("Exploration navigation requires a current observed click in the teaching tab.");
      }
    }
    if (navigation && !["click", "goto"].includes(last.type)) throw new Error("The operation has no typed navigation action.");
    try {
      let earlier = actions.slice(0, -1);
      let completed;
      if (exploring && earlier.length) {
        completed = await evaluate(target, observation.contextId,
          `globalThis.WebGPTRunner.runActions(${JSON.stringify(observation.state)},${JSON.stringify(earlier)})`);
        if (!completed?.ok) return { execution: completed };
        earlier = [];
      }
      const outcome = await executeBound(target, observation.binding, navigation, navigating => evaluate(target, observation.contextId,
        navigating
          ? `(async () => {
              const state = ${JSON.stringify(observation.state)};
              const earlier = ${JSON.stringify(earlier)};
              const completed = earlier.length ? await globalThis.WebGPTRunner.runActions(state, earlier) : { ok: true, results: [] };
              if (!completed.ok) return completed;
              const last = (${dispatchNavigation})(state, ${JSON.stringify(last)}, ${JSON.stringify(navigation)});
              return { ...last, results: [...completed.results, ...last.results] };
            })()`
          : `globalThis.WebGPTRunner.runActions(${JSON.stringify(observation.state)},${JSON.stringify(actions)})`,
        navigating));
      // The new document itself can confirm the final click's navigation when
      // Chrome tears down its execution context before returning the receipt.
      const actionReceipt = exploring && outcome.confirmedNavigation
        ? { ok: true, results: [{ action: { type: last.type, targetId: last.targetId }, result: { ok: true } }] }
        : outcome.result;
      const execution = completed
        ? { ...actionReceipt, results: [...completed.results, ...(actionReceipt?.results || [])] }
        : actionReceipt;
      return { execution, navigation: outcome.navigation, target: outcome.target };
    } catch {
      return { execution: { ok: false, uncertain: true, code: "BROWSER_ACTION_RECEIPT_UNAVAILABLE" } };
    }
  }

  return {
    invalidate(event) {
      local(current).observation = null;
      verifiedFresh = undefined;
      browserSession.invalidate(event);
    },
    close: () => browserSession.close(),
    hasUncertainWrite: () => browserSession.hasUncertainWrite,
    async handle(method, params = {}) {
      if (method === "check_candidate_source") return checkCandidateSource(params);
      if (method === "capture_screenshot") return browserSession.run(captureScreenshot);
      if (method === "inspect_document") return browserSession.run(() => inspectDocument(params));
      if (method === "inspect_browser_effect") return browserSession.run(() => inspectBrowserEffect(params));
      if (method === "recover_verification") return recoverVerification(params.operationId);
      if (method === "settle_adapter_verification") {
        if (!preview || params.operationId !== previewOperationId || !["activated", "abandoned"].includes(params.outcome)) {
          return { settled: false };
        }
        const temporary = fresh?.definition ?? verifiedFresh?.proof.definition;
        const staged = loadedDefinitions(current);
        if (temporary && staged.get(temporary.candidate.adapterId) === temporary) staged.delete(temporary.candidate.adapterId);
        if (params.outcome === "activated") {
          staged.set(preview.candidate.adapterId, preview);
        }
        // A locally activated adapter can still opt in to a fresh-tab proof.
        if (params.outcome !== "activated" || current !== primary) {
          preview = undefined;
          previewOperationId = undefined;
        }
        fresh = undefined;
        verifiedFresh = undefined;
        teaching = false;
        return { settled: true };
      }
      if (typeof params.goal === "string" && params.goal.trim()) currentGoal = params.goal;
      if (typeof params.teaching === "boolean") teaching = params.teaching;
      if (method === "observe") return browserSession.run(() => observe());
      if (method === "interact_browser") return browserSession.run(() => interactBrowser(params));
      if (method === "list_site_tools") {
        const binding = await readBinding(current);
        return { binding, runtimeIdentity: hostRuntimeIdentity, mountedTools: reviewedCatalog(reviewedDefinitions(current, binding.url)) };
      }
      if (method === "unload_adapter") {
        for (const [id, { candidate }] of loadedDefinitions(current)) {
          if (candidate.requiredToolName === params.toolName && candidate.sha256 === params.sha256) {
            loadedDefinitions(current).delete(id);
          }
        }
        local(current).observation = null;
        return { unloaded: true };
      }
      if (method === "load_adapter") {
        const { candidate, acceptance, mountOnly } = params;
        if (params.verification === true) {
          if (mountOnly === true || !fresh || !sameReviewedArtifact(preview?.candidate, candidate) ||
              !sameJson(preview.acceptance, acceptance)) {
            throw new Error("Only the passing reviewed candidate can load in the fresh verification tab.");
          }
        } else if (fresh) {
          throw new Error("The fresh tab can only load the adapter under verification.");
        }
        if (mountOnly === true) local(current).observation = null;
        const existing = params.verification === true ? undefined : loadedDefinitions(current).get(candidate?.adapterId);
        const definition = existing && sameJson(existing, { candidate, acceptance }) ? existing : { candidate, acceptance };
        if (!frameInspectionDriver) throw new Error("The reviewed tool needs a frame-aware browser host.");
        const binding = await readBinding(current);
        await validateCandidate(candidate, binding.url, acceptance);
        loadedDefinitions(current).set(candidate.adapterId, definition);
        if (mountOnly === true) return { mounted: true, adapterSha256: candidate.sha256 };
        if (fresh) fresh.definition = definition;
        return { binding, runtimeIdentity: hostRuntimeIdentity, mounted: true, adapterSha256: candidate.sha256,
          mountedTools: reviewedCatalog([definition]) };
      }
      if (method === "verify_candidate") {
        if (current !== primary) {
          throw new CandidateLoadError("preconditions", "ADAPTER_PREVIEW_TARGET_MISMATCH",
            "Candidate preview must use the selected tab.");
        }
        const { candidate: reviewed, scope, acceptance, navigation } = params;
        if (!reviewed || !scope || reviewed.origin !== scope.origin || reviewed.adapterId !== scope.adapterId ||
            reviewed.requiredCapability !== scope.requiredCapability || reviewed.requiredToolName !== scope.requiredToolName) {
          throw new CandidateLoadError("preconditions", "ADAPTER_PREVIEW_SCOPE_MISMATCH",
            "The reviewed candidate does not match the approved mint scope.");
        }
        const candidate = { ...reviewed, pathPrefix: scope.pathPrefix, startPath: scope.startPath,
          allowedTools: scope.allowedTools, allowedEffects: scope.allowedEffects };
        const definition = { candidate, acceptance };
        const binding = await readBinding(current);
        try {
          if (!frameInspectionDriver) throw new CandidateLoadError("validation", "ADAPTER_BINDING_INVALID",
            "The reviewed tool needs a frame-aware browser host.");
          if (!acceptance) throw new CandidateLoadError("validation", "ADAPTER_ACCEPTANCE_INVALID",
            "Candidate preview needs exact reviewed test input.");
          await validateCandidate(candidate, binding.url, acceptance);
          const { proof, target } = await runReviewed(current, definition, acceptance.input,
            { ...params, binding: params.binding ?? binding }, "preview");
          if (proof.status === "verified") {
            preview = definition;
            previewOperationId = params.operationId;
          }
          const verification = reviewedReceipt(candidate, proof);
          if (proof.status === "uncertain") verification.recoveryId = params.operationId;
          return { ...reviewedOutput(proof, target), verification };
        } catch (error) {
          if (!(error instanceof CandidateLoadError)) throw error;
          return { binding, runtimeIdentity: hostRuntimeIdentity, verification: verificationReceipt(candidate, {
            status: "failed", stage: error.stage, code: error.code, reason: error.code, observed: error.message, checks: [],
            browserSessionRevision, reviewedToolSha256: candidate.reviewedToolSha256,
          }) };
        }
      }
      if (method === "open_verification") {
        if (current !== primary || !preview || !inScope(params.url, preview.candidate) ||
            !inScope(params.url, params.scope)) {
          throw new Error("Fresh verification must begin within the reviewed adapter scope.");
        }
        current = await openVerification(params.url, params.scope);
        fresh = { acceptance: preview.acceptance };
        teaching = true;
        return { binding: await readBinding(current), runtimeIdentity: hostRuntimeIdentity };
      }
      if (method === "inspect_verification") {
        if (!fresh || !sameReviewedArtifact(preview?.candidate, params.candidate) ||
            !sameJson(params.acceptance, fresh.acceptance)) {
          throw new Error("There is no matching fresh verification.");
        }
        const binding = await readBinding(current);
        const driver = reviewedDriver(current, preview);
        const tool = preview.candidate.reviewedTool;
        const blockers = [];
        for (const check of tool.checks) {
          if (!["empty", "unchanged"].includes(check.kind)) continue;
          const reading = await driver.resolveFrame(check.framePath ?? tool.framePath ?? [], "witness")
            .then(frame => driver.readCheck(frame, check, witnessSalt)).catch(() => null);
          if (!reading?.present || (check.kind === "empty" && reading.value !== "")) {
            blockers.push({ fieldKey: check.fieldKey, code: check.kind === "unchanged" ? "ELEMENT_IDENTITIES_UNAVAILABLE" :
              reading?.present ? "FIELD_NOT_EMPTY" : "FIELD_NOT_VISIBLE" });
          }
        }
        return { binding, runtimeIdentity: hostRuntimeIdentity, ready: blockers.length === 0, blockers };
      }
      if (method === "verify_workflow") {
        const proof = fresh ?? verifiedFresh?.proof;
        const matchesVerifiedDocument = frame => !verifiedFresh || (verifiedFresh.target === current &&
          verifiedFresh.binding.tabId === current.tabId && verifiedFresh.binding.documentId === frame.documentId &&
          verifiedFresh.binding.url === frame.url);
        if (!proof?.reviewedEffect || !sameReviewedArtifact(proof.definition?.candidate, params.candidate) ||
            !sameJson(proof.acceptance, params.acceptance) || !matchesVerifiedDocument(await checkDocument(current))) {
          throw new Error("The fresh tab has no exact reviewed adapter action for this workflow.");
        }
        const { candidate } = proof.definition;
        const result = await browserSession.recheck(proof.reviewedEffect.operationId);
        if (!result) throw new Error("The fresh tab has no exact reviewed adapter action for this workflow.");
        const output = { ...reviewedOutput(result), verification: reviewedReceipt(candidate, result) };
        if (result.ok && fresh) {
          verifiedFresh = { target: current, binding: result.browserBinding, proof };
          fresh = undefined;
        }
        return output;
      }
      if (method !== "run_actions") throw new Error("Unsupported Chrome host operation.");
      const storage = local(current);
      const observation = storage.observation;
      const document = await readBinding(current);
      if (Array.isArray(params.actions) && params.actions.length) {
        const reviewed = await reviewedAction(current, params, document);
        if (reviewed) return reviewed;
      }
      if (browserSession.hasUncertainWrite) throw new Error("Verify the previous reviewed write before using another browser action.");
      if (!observation || observation.binding.observationId !== (params.observationId ?? params.binding?.observationId) ||
          observation.binding.url !== document.url || !Array.isArray(params.actions) ||
          params.actions.length < 1 || params.actions.length > 16) {
        throw new Error("Use the fresh observation for this exact browser document.");
      }
      browserSession.assertObservation(observation.binding.observationId, document);
      storage.observation = null;
      if (teaching && params.protectedFields !== undefined) {
        const { actions, protectedFields } = params;
        if (!Array.isArray(protectedFields) || protectedFields.length > 32 ||
            protectedFields.some(selector => typeof selector !== "string" || !selector.trim() || selector.length > 1200)) {
          throw new Error("The teaching run has invalid protected verification fields.");
        }
        if (protectedFields.length && actions.some(action => ["fill", "press"].includes(action?.type))) {
          const targets = actions.map(action => ({ type: action?.type, targetId: action?.targetId, key: action?.key }));
          const blocked = await evaluate(current, observation.contextId,
            `(${blockedTeachingWrite})(${JSON.stringify(observation.state)},${JSON.stringify(targets)},${JSON.stringify(protectedFields)})`);
          if (blocked >= 0) {
            const code = "TEACHING_VERIFICATION_FIELD_PROTECTED";
            return { ...await observe(), execution: { ok: false, code, results: targets.map(({ type, targetId }, index) => ({
              action: { type, targetId }, result: { ok: false, code: index === blocked ? code : "TEACHING_BATCH_NOT_DISPATCHED" },
            })) } };
          }
        }
      }
      const result = await browserSession.run(() => runOrdinary(current, observation, params.actions, params.navigation));
      try {
        return { ...result, ...await observe() };
      } catch {
        if (result.navigation && teaching) {
          const binding = await readBinding(current);
          return { ...result, binding, runtimeIdentity: hostRuntimeIdentity, projection: { status: "failed" } };
        }
        return { execution: { ...result.execution, uncertain: true, code: "BROWSER_ACTION_OBSERVATION_UNAVAILABLE" } };
      }
    },
  };
}
