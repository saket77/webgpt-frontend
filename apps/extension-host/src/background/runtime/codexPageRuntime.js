import { parse } from "acorn";
import {
  PAGE_RUNTIME_ADAPTER_SCRIPT_FILES,
  PAGE_RUNTIME_DIGEST,
  PAGE_RUNTIME_PRELUDE_SCRIPT_FILES,
  PAGE_RUNTIME_TAIL_SCRIPT_FILES,
  PAGE_RUNTIME_VERSION,
} from "./contentScriptFiles.js";
import {
  assertScopedAdapterSource, validAdapterId, validCapabilityId, validOperationName,
} from "./codexArtifactPolicy.js";
import { accessibleControls, inspectionRequest, inspectVisibleDocument } from "./codexDocumentInspection.js";
import {
  blockedTeachingWrite, checkBlockers, checkEvidence, plannedWrites, readChecks, readData, runScopedTool, verificationChecks,
} from "./codexVerification.js";

export const codexHostTransportVersion = 1;
export const runtimeIdentity = Object.freeze({
  runtimeAbi: "webgpt-page-runtime-iife-v1",
  runtimeVersion: PAGE_RUNTIME_VERSION,
  runtimeDigest: PAGE_RUNTIME_DIGEST,
});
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
      adapters ??= readLayer(Object.values(PAGE_RUNTIME_ADAPTER_SCRIPT_FILES)).catch(error => {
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

function acceptanceFor(candidate, acceptance, action) {
  if (acceptance) {
    if (acceptance.toolName !== candidate.requiredToolName || acceptance.requiredCapability !== candidate.requiredCapability) {
      throw new Error("The acceptance checks do not match this reviewed capability.");
    }
    verificationChecks(acceptance.checks);
    plannedWrites(acceptance.input, acceptance.checks);
    return acceptance;
  }
  const checks = verificationChecks(candidate.executionPolicy?.checks);
  if (!action) return { checks };
  const { type: _type, ...input } = action;
  return { input, checks, replay: true };
}

function reviewedAcceptance(candidate, acceptance) {
  try {
    return acceptanceFor(candidate, acceptance);
  } catch {
    throw new CandidateLoadError("validation", "ADAPTER_ACCEPTANCE_INVALID",
      "The reviewed candidate’s tool and evidence checks do not match the approved action.");
  }
}

async function validateCandidate(candidate, url, acceptance) {
  if (!Object.entries(runtimeIdentity).every(([key, value]) => candidate?.[key] === value) ||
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
  const { checks } = reviewedAcceptance(candidate, acceptance);
  const policy = checkCandidateSource({ source: candidate.source, fieldKeys: checks.map(check => check.fieldKey) });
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
  if (!["chrome", "browserbase"].includes(hostKind) || !page || !["http:", "https:"].includes(page.protocol) ||
      page.username || page.password || (binding.origin !== undefined && page.origin !== binding.origin) ||
      !Number.isSafeInteger(binding.tabId) || binding.tabId < 0 ||
      typeof binding.documentId !== "string" || !binding.documentId ||
      !Object.entries(runtimeIdentity).every(([field, value]) => boundIdentity?.[field] === value) ||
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
      body: JSON.stringify({ host: hostKind, browserContext: { tabId, documentId, url, runtimeIdentity } }),
    });
    if (response.ok) body = await response.json();
  } catch {
    signal?.throwIfAborted();
    // Fetch errors can include connection details.
  }
  if (hostKind === "browserbase" && response?.status === 409) {
    throw new Error("Set the same absolute WEBGPT_ARTIFACTS_DIR for the Browserbase CLI and local planner backend.");
  }
  if (body?.ok !== true || !Array.isArray(body.adapters)) {
    throw new Error("The WebGPT adapter registry did not return approved adapters.");
  }

  const ids = new Set();
  const tools = new Set();
  for (const candidate of body.adapters) {
    signal?.throwIfAborted();
    await validateCandidate(candidate, page.href);
    if (ids.has(candidate.adapterId) || tools.has(candidate.requiredToolName) ||
        (hostKind === "browserbase" && (candidate.allowedEffects.length !== 1 || candidate.allowedEffects[0] !== "read" ||
          candidate.navigationTransitions?.length || candidate.candidateNavigationTransitions?.length))) {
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

function sameWitness(checks, before, after) {
  return checks.every(({ kind }, index) => {
    const initial = before[index];
    const current = after[index];
    if (kind === "unchanged") {
      return Array.isArray(initial?.identities) && Array.isArray(current?.identities) &&
        sameJson(initial.identities, current.identities);
    }
    if (kind === "visible") return typeof initial?.visible === "boolean" && initial.visible === current?.visible;
    if (initial?.visible !== true || current?.visible !== true) return false;
    return initial.value != null && current.value != null && sameJson(initial.value, current.value);
  });
}

function candidateVerification({ checks, before, planned, readValues, invocation, outcome }, after) {
  const result = settledReceipt(outcome?.result) ? outcome.result : undefined;
  const evidence = checkEvidence(checks, before, after, result?.writes || [], readValues);
  const passed = result?.ok === true && !result.attempts && evidence.every(check => check.passed) &&
    planned.every(write => result.writes?.includes(write.fieldKey));
  if (passed) return { status: "passed", checks: evidence, invocation };
  const uncertain = !result || result.writes.length || result.attempts || result.dispatched || outcome?.navigation ||
    (planned.length && !sameWitness(checks, before, after)) || evidence.some(check => check.kind === "unchanged" && !check.passed);
  return { status: uncertain ? "uncertain" : "failed", checks: evidence,
    reason: uncertain ? "ADAPTER_EFFECT_UNCERTAIN" : "ADAPTER_CHECK_FAILED" };
}

function settledReceipt(result) {
  return typeof result?.ok === "boolean" && Array.isArray(result.writes) &&
    Number.isSafeInteger(result.attempts) && typeof result.dispatched === "boolean";
}

function linkScope(destination, navigation) {
  return navigation.transitions.some(rule => rule.toUrl ? rule.toUrl === destination.href
    : inScope(destination.href, { origin: navigation.origin, pathPrefix: rule.toPathPrefix }));
}

// Runs only for a typed action bound to a reviewed navigation transition. A
// synchronous browser dispatch lets the original execution receipt arrive
// before Chrome tears down the old JavaScript world.
function dispatchNavigation(state, action, navigation) {
  const result = error => ({
    ok: !error, results: [{ action: { type: action.type, targetId: action.targetId }, result: { ok: !error } }],
    ...(error && { error }),
  });
  const permitted = href => {
    const url = new URL(href, location.href);
    return ["http:", "https:"].includes(url.protocol) && url.origin === navigation.origin && !url.username && !url.password &&
      navigation.transitions.some(rule => rule.toUrl ? rule.toUrl === url.href
        : rule.toPathPrefix === "/" || url.pathname === rule.toPathPrefix || url.pathname.startsWith(rule.toPathPrefix + "/"));
  };
  if (action.type === "goto") {
    if (!permitted(action.url)) return result("The destination is outside the approved transition.");
    location.assign(action.url);
    return result();
  }
  const matches = state.controls.filter(control => control.id === action.targetId);
  if (matches.length !== 1 || !matches[0].selector || matches[0].visible === false || matches[0].enabled === false) {
    return result("The navigation control is unavailable.");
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
    return result("The navigation control is outside the approved transition.");
  }
  element.click();
  return result();
}

export function createCodexPageRuntime({
  goal, primary, requireDocument, openVerification, performNavigation, isStopped,
  sendCommand = sendChromeCommand, readAsset = readChromeAsset,
}) {
  const { loadLayers, loadBundledAdapters } = getLayerLoader(readAsset);
  let current = primary;
  let currentGoal = goal;
  let teaching = false;
  let preview;
  let fresh;
  let verifiedFresh;
  let pendingRecovery;
  const targets = new WeakMap();
  const definitions = new WeakMap();
  const witnessSalt = crypto.randomUUID();

  function local(target) {
    const cached = targets.get(target);
    if (cached?.documentId === target.documentId) return cached;
    const state = { documentId: target.documentId, mounted: new Map() };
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

  async function evaluateScopedTool(target, contextId, expression, navigating) {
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
      return await Promise.race([evaluate(target, contextId, expression, navigating), deadline]);
    } catch (error) {
      clearTimeout(timer);
      if (timedOut) {
        await checkDocument(target).then(() => sendCommand(target, "Runtime.terminateExecution")).catch(() => {});
      }
      await evaluate(target, contextId, "globalThis.__webgptCloseScopedTool?.()").catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function witness(target, checks) {
    const storage = local(target);
    storage.witnessWorld ||= makeWorld(target);
    return evaluate(target, await storage.witnessWorld, `(${readChecks})(${JSON.stringify(checks)},${JSON.stringify(witnessSalt)})`);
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
    const before = await checkDocument(target);
    const storage = local(target);
    const saved = storage.observation;
    const binding = { tabId: target.tabId, documentId: before.documentId, url: before.url };
    const compatible = saved?.binding.documentId === binding.documentId && saved.binding.url === binding.url;
    const controls = compatible ? (saved.state.controls || []).slice(0, 500).flatMap(({ id, selector, visible, enabled }) =>
      typeof id === "string" && typeof selector === "string" && selector.length <= 500 && visible !== false && enabled !== false
        ? [{ id, selector }] : []) : [];
    storage.inspectionWorld ??= makeWorld(target).catch(error => {
      storage.inspectionWorld = undefined;
      throw error;
    });
    let inspection;
    try {
      inspection = await evaluate(target, await storage.inspectionWorld,
        `(${inspectVisibleDocument})(${JSON.stringify({ ...options, controls })})`);
    } catch (error) {
      storage.inspectionWorld = undefined;
      if (!options.accessibility) throw error;
      inspection = { elements: [], examined: 0, truncated: false, documentInspectionUnavailable: true };
    }
    if (inspection?.invalidSelector) throw new Error("The document inspection CSS selector is invalid.");
    if (!Array.isArray(inspection?.elements)) throw new Error("Chrome could not inspect the selected document.");
    if (options.accessibility) {
      try {
        const { nodes } = await sendCommand(target, "Accessibility.getFullAXTree", { frameId: target.frameId });
        if (!Array.isArray(nodes)) throw new Error("Chrome did not return an accessibility tree.");
        inspection.accessibility = accessibleControls(nodes, options.query, options.limit);
      } catch {
        inspection.accessibilityUnavailable = true;
      }
    }
    const after = await checkDocument(target);
    if (target !== current || after.documentId !== binding.documentId || after.url !== binding.url) {
      throw new Error("The selected browser document changed during inspection.");
    }
    if (compatible) binding.observationId = saved.binding.observationId;
    return { binding, ...inspection };
  }

  async function mount(target, source, label) {
    const [prelude, tail] = await loadLayers();
    const contextId = await makeWorld(target);
    const script = [prelude, ...(source ? [source] : []), tail, "void 0"].join(FILE_SEPARATOR);
    await evaluate(target, contextId, `${script}\n//# sourceURL=webgpt-codex://runtime/${label}.js`);
    return contextId;
  }

  async function ensureMounted(target, definition) {
    const { candidate, acceptance } = definition;
    const storage = local(target);
    if (!storage.mounted.has(definition)) {
      const { url } = await checkDocument(target);
      await validateCandidate(candidate, url, acceptance);
      try {
        const contextId = await mount(target, candidate.source, `candidate-${candidate.sha256}`);
        storage.mounted.set(definition, { contextId });
      } catch {
        throw new CandidateLoadError("mount", "ADAPTER_MOUNT_FAILED",
          "Chrome could not evaluate the reviewed adapter in its isolated page runtime.");
      }
    }
    return storage.mounted.get(definition);
  }

  async function routeCandidate(target, definition, { required = false } = {}) {
    const { candidate } = definition;
    const mounted = await ensureMounted(target, definition);
    const { state, routes, handlers, provides } = await evaluate(target, mounted.contextId, `(() => {
      const state = globalThis.WebGPTExtractState(${JSON.stringify({ goal: currentGoal, step: 1 })});
      const registry = globalThis.WebGPTContentAdapters;
      const routes = registry.getPrivateToolRoutes();
      return { state, handlers: globalThis.WebGPTConnectorTools.list(),
        routes: Object.fromEntries(Object.entries(routes).map(([name, route]) => [name, {
          adapterId: route.adapterId, realm: route.realm, effect: route.effect,
          requiresAuthorization: route.requiresAuthorization === true,
        }])),
        provides: registry.getAdapterProvides(${JSON.stringify(candidate.adapterId)}) };
    })()`).catch(() => {
      throw new CandidateLoadError("route", "ADAPTER_ROUTE_INSPECTION_FAILED",
        "Chrome could not inspect the candidate’s registered tools.");
    });
    const allowed = new Set(candidate.allowedTools);
    if (state?.adapterInfo?.errors?.length) {
      throw new CandidateLoadError("route", "ADAPTER_ROUTE_DISCOVERY_FAILED",
        "The adapter reported an error during page matching or tool discovery.");
    }
    if (provides?.[candidate.requiredCapability] !== candidate.requiredToolName) {
      throw new CandidateLoadError("route", "ADAPTER_CAPABILITY_NOT_PROVIDED",
        `The loaded adapter must provide "${candidate.requiredCapability}" as "${candidate.requiredToolName}".`);
    }
    if (handlers?.some(name => !allowed.has(name)) ||
        !handlers?.includes(candidate.requiredToolName) ||
        (state.connectorTools || []).some(tool => !allowed.has(tool.name))) {
      throw new CandidateLoadError("route", "ADAPTER_ROUTE_MISMATCH",
        "The registered handler, tool, or capability did not match the reviewed adapter contract.");
    }
    const tools = (state.connectorTools || []).filter(tool => {
      const route = routes?.[tool.name];
      return tool.name === candidate.requiredToolName && route?.adapterId === candidate.adapterId &&
        route?.realm === "page" && !route.requiresAuthorization &&
        candidate.allowedEffects.includes(route.effect) && handlers.includes(tool.name);
    });
    if (required && !tools.some(tool => tool.name === candidate.requiredToolName)) {
      if (!(state.connectorTools || []).some(tool => tool.name === candidate.requiredToolName)) {
        throw new CandidateLoadError("route", "ADAPTER_TOOL_NOT_ADVERTISED",
          "The candidate registered its handler but did not advertise the reviewed tool on the current page. Check match and provideTools.");
      }
      throw new CandidateLoadError("route", "ADAPTER_ROUTE_MISMATCH",
        "The tool’s live execution route did not match the reviewed page and effect scope.");
    }
    return { state, mounted, tools, routes };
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
    const definitions = teaching && !fresh?.definition ? [] : [...loadedDefinitions(target).values()];
    const names = new Map();
    const adapterIds = [...(baseState.adapterInfo?.activeAdapterIds || [])];
    const connectorTools = new Map((baseState.connectorTools || []).map(tool => [tool.name, tool]));
    for (const definition of definitions) {
      if (!inScope(url, definition.candidate)) continue;
      const { tools } = await routeCandidate(target, definition);
      if (tools.length) adapterIds.push(definition.candidate.adapterId);
      for (const tool of tools) {
        if (names.has(tool.name)) throw new Error("Two verified adapters expose the same tool name.");
        names.set(tool.name, definition);
        connectorTools.set(tool.name, tool);
      }
    }
    const after = await checkDocument(target);
    if (after.url !== url) throw new Error("The browser location changed during observation.");
    const binding = { tabId: target.tabId, documentId, url, observationId: crypto.randomUUID() };
    const state = scopedObservation(baseState, [...connectorTools.values()], [...new Set(adapterIds)]);
    storage.observation = { state, binding, contextId, names };
    return { state, binding, runtimeIdentity,
      mountedTools: [...names].map(([name, { candidate }]) => ({ name, sha256: candidate.sha256 })) };
  }

  async function executeBound(target, from, navigation, dispatch) {
    if (!navigation) return { result: await dispatch(false) };
    if (!navigation.transitions?.length || navigation.origin !== target.origin || typeof performNavigation !== "function") {
      throw new Error("The operation has no approved browser transition.");
    }
    const result = await performNavigation(target, { ...navigation, from }, () => dispatch(true));
    return { result: result.result, navigation: result.navigation, target: result.target };
  }

  async function runCandidate(target, definition, action, contract, from, { navigation, operationId, phase }) {
    const routed = await routeCandidate(target, definition, { required: true });
    const effect = routed.routes[action.type]?.effect;
    const reading = effect === "read";
    const checks = contract.replay && !reading
      ? contract.checks.filter(check => !["value", "committed"].includes(check.kind) ||
          Object.hasOwn(contract.input.fieldValues || {}, check.fieldKey)).map(check =>
          ["value", "committed"].includes(check.kind) ? { ...check, equals: contract.input.fieldValues[check.fieldKey] } : check)
      : contract.checks;
    const planned = plannedWrites(contract.input, checks);
    if (!routed.tools.some(tool => tool.name === action.type) || (effect === "read" && (planned.length || navigation)) ||
        (effect === "write" && !planned.length && !navigation) || (!checks.length && effect === "write")) {
      throw new CandidateLoadError("preconditions", "ADAPTER_ACTION_SCOPE_INVALID",
        "The requested action does not match the reviewed adapter scope.");
    }
    const before = await witness(target, checks).catch(() => {
      throw new CandidateLoadError("preconditions", "ADAPTER_EVIDENCE_UNAVAILABLE",
        "Chrome could not check the approved evidence selectors before executing the tool.");
    });
    const blockers = checkBlockers(checks, before);
    if (blockers.length) {
      const { code, fieldKey, detail } = blockers.find(blocker => blocker.code === "ELEMENT_IDENTITIES_UNAVAILABLE") || blockers[0];
      return { before, verification: { status: "failed", stage: "preconditions", code, reason: code, fieldKey,
        ...(detail && { observed: detail }), blockers, checks: [] } };
    }
    if (!navigation && planned.some(write => !checks.some((check, index) =>
      check.selector === write.selector && before[index]?.visible))) {
      return { before, verification: { status: "failed", reason: "WRITE_TARGET_UNAVAILABLE", checks: [] } };
    }
    const frame = await checkDocument(target);
    if (target.tabId !== from.tabId || frame.documentId !== from.documentId || frame.url !== from.url) {
      throw new CandidateLoadError("preconditions", "ADAPTER_DOCUMENT_CHANGED", "The page changed before invoking the reviewed tool.");
    }
    const invocation = { adapterId: routed.routes[action.type].adapterId, capability: definition.candidate.requiredCapability,
      toolName: action.type, observationId: from.observationId };
    const record = { operationId, phase, from, target, definition, before, checks, planned, invocation, readValues: contract.replay && reading };
    const canRecover = typeof operationId === "string" && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/u.test(operationId);
    if (canRecover) pendingRecovery = record;
    try {
      record.outcome = await executeBound(target, from, navigation, navigating => evaluateScopedTool(target, routed.mounted.contextId,
        `(${runScopedTool})(${JSON.stringify(routed.state)},${JSON.stringify(action)},${JSON.stringify(planned)},${JSON.stringify(navigation)})`,
        navigating));
      record.after = await witness(target, checks);
      const { outcome, after } = record;
      const verification = candidateVerification(record, after);
      const passed = verification.status === "passed";
      return { before, writes: outcome.result?.writes || [], navigation: outcome.navigation, target: outcome.target,
        ...(passed && reading && { data: readData(checks, after) }), verification: { ...verification,
          ...(canRecover && { recoveryId: operationId }),
        } };
    } catch {
      return { before, verification: { status: "uncertain", reason: "ADAPTER_RECEIPT_UNAVAILABLE", checks: [],
        ...(canRecover && { recoveryId: operationId }),
      } };
    }
  }

  async function recoverVerification(operationId) {
    const unknown = { recoveryId: operationId, status: "unknown", checks: [] };
    const record = pendingRecovery;
    if (!record || record.operationId !== operationId || record.target !== current) return unknown;
    const { from, target, checks, before, planned, outcome, phase, definition, invocation } = record;
    const originalDocument = frame => target.tabId === from.tabId && frame.documentId === from.documentId && frame.url === from.url;
    let after;
    try {
      if (!originalDocument(await checkDocument(target))) return unknown;
      after = await witness(target, checks);
      if (!originalDocument(await checkDocument(target))) return unknown;
    } catch {
      return unknown;
    }
    const evidence = candidateVerification(record, after);
    const baselineMatches = sameWitness(checks, before, after);
    if (!baselineMatches) record.baselineDiverged = true;
    const matchedFields = planned.filter(write => checks.some(({ kind, fieldKey, selector }, index) =>
      (kind === "value" || kind === "committed") && fieldKey === write.fieldKey && selector === write.selector &&
      after[index]?.visible === true && sameJson(after[index].value, write.value))).map(write => write.fieldKey);
    const snapshot = { ...unknown, checks: evidence.checks, baselineMatches, matchedFields };
    const result = outcome?.result;
    if (!settledReceipt(result)) return snapshot;
    if (evidence.status === "passed") {
      if (phase === "preview") preview = definition;
      if (phase === "action" && fresh?.definition === definition) fresh.effect = { before, writes: result.writes };
      return { ...snapshot, status: "confirmed", verification: verificationReceipt(definition.candidate, evidence),
        ...(phase === "action" && { execution: { ok: true, uncertain: false, adapterSha256: definition.candidate.sha256,
          checks: evidence.checks, results: [{ action: { type: invocation.toolName }, result: { ok: true } }],
        } }),
      };
    }
    // A visual match alone cannot establish that a missing write receipt caused no effect.
    if (planned.length && baselineMatches && !record.baselineDiverged && (!record.after || sameWitness(checks, before, record.after)) &&
        result.writes.length === 0 && result.attempts === 0 && !result.dispatched && !outcome.navigation) {
      return { ...snapshot, status: "unchanged" };
    }
    return snapshot;
  }

  async function runOrdinary(target, observation, actions, navigation, operationId) {
    const named = actions.filter(action => observation.names.has(action?.type));
    if (named.length) {
      if (actions.length !== 1) throw new Error("A reviewed adapter tool runs in its own action batch.");
      const [action] = named;
      const definition = observation.names.get(action.type);
      if (fresh && (definition !== fresh.definition || fresh.effect ||
          !sameJson(action, { ...fresh.acceptance.input, type: fresh.acceptance.toolName }))) {
        throw new Error("Fresh verification must repeat the exact approved candidate action once.");
      }
      const contract = fresh?.acceptance || acceptanceFor(definition.candidate, null, action);
      const { before, writes, data, verification, navigation: transitioned, target: resultingTarget } =
        await runCandidate(target, definition, action, contract, observation.binding, { navigation, operationId, phase: "action" });
      const ok = verification.status === "passed";
      if (fresh && ok) fresh.effect = { before, writes };
      return { navigation: transitioned, target: resultingTarget, execution: {
        ok, uncertain: verification.status === "uncertain", adapterSha256: definition.candidate.sha256,
        ...(verification.recoveryId && { recoveryId: verification.recoveryId }),
        checks: verification.checks, results: [{
          action: { type: action.type }, result: { ok, ...(data && { data }), ...(verification.reason && { code: verification.reason }) },
        }],
      } };
    }
    if (fresh) throw new Error("Fresh verification requires the approved named adapter action.");
    const available = new Set((observation.state.connectorTools || []).map(tool => tool.name));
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
    if (navigation && !["click", "goto"].includes(last.type)) throw new Error("The operation has no typed navigation action.");
    try {
      const outcome = await executeBound(target, observation.binding, navigation, navigating => evaluate(target, observation.contextId,
        navigating
          ? `(async () => {
              const state = ${JSON.stringify(observation.state)};
              const earlier = ${JSON.stringify(actions.slice(0, -1))};
              const completed = earlier.length ? await globalThis.WebGPTRunner.runActions(state, earlier) : { ok: true, results: [] };
              if (!completed.ok) return completed;
              const last = (${dispatchNavigation})(state, ${JSON.stringify(last)}, ${JSON.stringify(navigation)});
              return { ...last, results: [...completed.results, ...last.results] };
            })()`
          : `globalThis.WebGPTRunner.runActions(${JSON.stringify(observation.state)},${JSON.stringify(actions)})`,
        navigating));
      return { execution: outcome.result, navigation: outcome.navigation, target: outcome.target };
    } catch {
      return { execution: { ok: false, uncertain: true, code: "BROWSER_ACTION_RECEIPT_UNAVAILABLE" } };
    }
  }

  return {
    invalidate() {
      local(current).observation = null;
      pendingRecovery = undefined;
      verifiedFresh = undefined;
    },
    async handle(method, params = {}) {
      if (method === "check_candidate_source") return checkCandidateSource(params);
      if (method === "capture_screenshot") return captureScreenshot();
      if (method === "inspect_document") return inspectDocument(params);
      if (method === "recover_verification") return recoverVerification(params.operationId);
      if (["run_actions", "verify_candidate", "open_verification", "load_adapter", "unload_adapter"].includes(method)) {
        pendingRecovery = undefined;
        verifiedFresh = undefined;
      }
      if (typeof params.goal === "string" && params.goal.trim()) currentGoal = params.goal;
      if (typeof params.teaching === "boolean") teaching = params.teaching;
      if (method === "observe") return observe();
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
          if (mountOnly === true || !fresh || preview?.candidate.sha256 !== candidate?.sha256 || preview.candidate.draftId !== candidate?.draftId ||
              !sameJson(preview.acceptance, acceptance)) {
            throw new Error("Only the passing reviewed candidate can load in the fresh verification tab.");
          }
        } else if (fresh) {
          throw new Error("The fresh tab can only load the adapter under verification.");
        }
        if (mountOnly === true) local(current).observation = null;
        const existing = params.verification === true ? undefined : loadedDefinitions(current).get(candidate?.adapterId);
        const definition = existing && sameJson(existing, { candidate, acceptance }) ? existing : { candidate, acceptance };
        await ensureMounted(current, definition);
        loadedDefinitions(current).set(candidate.adapterId, definition);
        if (mountOnly === true) return { mounted: true, adapterSha256: candidate.sha256 };
        if (fresh) fresh.definition = definition;
        return observe();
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
        const storage = local(current);
        const start = storage.observation?.binding;
        if (!start || (params.observationId && start.observationId !== params.observationId)) {
          throw new CandidateLoadError("preconditions", "ADAPTER_PREVIEW_OBSERVATION_STALE",
            "Candidate preview requires the current browser observation.");
        }
        storage.observation = null;
        let result;
        try {
          const contract = reviewedAcceptance(candidate, acceptance);
          result = await runCandidate(current, definition, { ...contract.input, type: candidate.requiredToolName },
            contract, start, { navigation, operationId: params.operationId, phase: "preview" });
        } catch (error) {
          const known = error instanceof CandidateLoadError;
          const code = known ? error.code : "ADAPTER_CANDIDATE_UNAVAILABLE";
          const verification = verificationReceipt(candidate, {
            status: "failed", code, reason: code, checks: [],
            ...(known ? { stage: error.stage, observed: error.message } : {}),
          });
          try {
            return { ...await observe(), verification };
          } catch {
            return { verification, postObservationUnavailable: true };
          }
        }
        if (result.verification.status === "passed") preview = definition;
        const verification = verificationReceipt(candidate, result.verification);
        // The witnessed effect and its receipt survive a post-action refresh.
        // A tool may disappear once it has changed the page's state.
        const expected = result.navigation?.to ?? start;
        const resetObserver = () => {
          const storage = local(current);
          storage.observation = null;
          if (teaching) storage.teachingWorld = undefined;
          else storage.baseWorld = undefined;
        };
        const refresh = async () => {
          const frame = await checkDocument(current);
          if (frame.documentId !== expected.documentId || frame.url !== expected.url) {
            throw new Error("The preview document changed before observation.");
          }
          const observation = await observe();
          if (observation.binding.documentId !== expected.documentId || observation.binding.url !== expected.url) {
            throw new Error("The preview document changed during observation.");
          }
          return observation;
        };
        try {
          const observation = await refresh().catch(() => {
            resetObserver();
            return refresh();
          });
          return { ...observation, verification,
            ...(result.navigation && { navigation: result.navigation }),
            ...(result.target && { target: result.target }),
          };
        } catch {
          resetObserver();
          return { verification, postObservationUnavailable: true };
        }
      }
      if (method === "open_verification") {
        if (current !== primary || !preview || !inScope(params.url, preview.candidate) ||
            !inScope(params.url, params.scope)) {
          throw new Error("Fresh verification must begin within the reviewed adapter scope.");
        }
        current = await openVerification(params.url, params.scope);
        fresh = { acceptance: preview.acceptance };
        return observe();
      }
      if (method === "inspect_verification") {
        if (!fresh || params.candidate?.sha256 !== preview.candidate.sha256 ||
            !sameJson(params.acceptance, fresh.acceptance)) {
          throw new Error("There is no matching fresh verification.");
        }
        const before = await witness(current, fresh.acceptance.checks);
        const blockers = checkBlockers(fresh.acceptance.checks, before);
        return { ...await observe(), ready: !blockers.length, blockers };
      }
      if (method === "verify_workflow") {
        const proof = fresh ?? verifiedFresh?.proof;
        const matchesVerifiedDocument = frame => !verifiedFresh || (verifiedFresh.target === current &&
          verifiedFresh.binding.tabId === current.tabId && verifiedFresh.binding.documentId === frame.documentId &&
          verifiedFresh.binding.url === frame.url);
        if (!proof?.effect || proof.definition?.candidate.sha256 !== params.candidate?.sha256 ||
            !sameJson(proof.acceptance, params.acceptance) || !matchesVerifiedDocument(await checkDocument(current))) {
          throw new Error("The fresh tab has no exact reviewed adapter action for this workflow.");
        }
        const { candidate } = proof.definition;
        const { checks } = proof.acceptance;
        const after = await witness(current, checks);
        const evidence = checkEvidence(checks, proof.effect.before, after, proof.effect.writes);
        const passed = evidence.every(check => check.passed);
        const observation = await observe();
        if (!matchesVerifiedDocument(observation.binding)) throw new Error("The verified browser document changed.");
        const output = { ...observation, verification: verificationReceipt(candidate, {
          status: passed ? "passed" : "uncertain", checks: evidence,
          ...(passed ? {} : { reason: "FRESH_ADAPTER_EFFECT_UNCERTAIN" }),
        }) };
        if (passed && fresh) {
          verifiedFresh = { target: current, binding: observation.binding, proof };
          fresh = undefined;
          teaching = false;
        }
        if (!passed) verifiedFresh = undefined;
        return output;
      }
      if (method !== "run_actions") throw new Error("Unsupported Chrome host operation.");
      const storage = local(current);
      const observation = storage.observation;
      const document = await checkDocument(current);
      if (!observation || observation.binding.observationId !== (params.observationId ?? params.binding?.observationId) ||
          observation.binding.url !== document.url || !Array.isArray(params.actions) ||
          params.actions.length < 1 || params.actions.length > 16) {
        throw new Error("Use the fresh observation for this exact browser document.");
      }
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
      const result = await runOrdinary(current, observation, params.actions, params.navigation, params.operationId);
      try {
        return { ...result, ...await observe() };
      } catch {
        return { execution: { ...result.execution, uncertain: true, code: "BROWSER_ACTION_OBSERVATION_UNAVAILABLE",
          ...(pendingRecovery && { recoveryId: pendingRecovery.operationId }),
        } };
      }
    },
  };
}
