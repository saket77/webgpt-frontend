import { parse } from "acorn";
import { performHostStageCdpAction } from "@webgpt-mundhada/page-runtime/host-stage-cdp";
import {
  HOST_STAGE_FORMAT, compileHostStage, createBrowserSession, listReviewedScopeNodes, readScopedCheck, runHostStage, runReviewedHandler, validateReviewedArtifact,
} from "@webgpt-mundhada/page-runtime/browser-session";
import {
  PAGE_RUNTIME_PRELUDE_SCRIPT_FILES,
  PAGE_RUNTIME_TAIL_SCRIPT_FILES,
} from "./contentScriptFiles.js";
import {
  assertScopedAdapterSource, validAdapterId, validCapabilityId, validOperationName,
} from "./codexArtifactPolicy.js";
import {
  TARGET_RESOLUTION_LIMIT, accessibleControls, inspectionError, inspectionRequest, inspectVisibleDocument,
  scopedTargetResolution,
} from "./codexDocumentInspection.js";
import { browserEffectRequest, readBrowserEffect } from "./codexBrowserEffect.js";
import { runScopedBrowserAction, scopedInteractionRequest } from "./codexBrowserInteraction.js";
import { chromeRuntimeIdentity, runtimeIdentity } from "./codexRuntimeIdentity.js";

export const codexHostTransportVersion = 1;
export { chromeRuntimeIdentity, runtimeIdentity };
const { browserSessionRevision } = chromeRuntimeIdentity;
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
  const { source, fieldKeys, adapterId, requiredCapability, requiredToolName, executionFormat } = params || {};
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
    if (executionFormat === HOST_STAGE_FORMAT) {
      compileHostStage(source, parse);
    } else {
      assertScopedAdapterSource(source, parse, fieldKeys, contract);
    }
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
  const response = await fetch(chrome.runtime.getURL(`compatibility/${file}`));
  if (!response.ok) throw new Error("The bundled page runtime could not load.");
  return response.text();
}

function getLayerLoader(readAsset) {
  // Share bytes only among runs backed by the same asset reader.
  if (layerLoaders.has(readAsset)) return layerLoaders.get(readAsset);
  const readLayer = async files => (await Promise.all(files.map(file => readAsset(file)))).join(FILE_SEPARATOR);
  let layers;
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
  };
  layerLoaders.set(readAsset, loader);
  return loader;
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
  if (reviewedTool.executionFormat === HOST_STAGE_FORMAT) {
    try {
      return compileHostStage(candidate.source, parse);
    } catch {
      throw new CandidateLoadError("validation", "ADAPTER_SOURCE_POLICY_REJECTED",
        "The reviewed stage program is outside the supported browser tool contract.");
    }
  }
  const checks = reviewedTool.workflow?.stages.flatMap(stage => [...stage.checks, ...(stage.controls || [])]) ?? reviewedTool.checks;
  const policy = checkCandidateSource({ source: candidate.source,
    fieldKeys: [...new Set(checks.map(check => check.fieldKey))],
    adapterId: candidate.adapterId, requiredCapability: candidate.requiredCapability, requiredToolName: candidate.requiredToolName,
  });
  if (!policy.allowed) throw new CandidateLoadError("validation", policy.code, policy.reason);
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

export function createCodexPageRuntime({
  primary, requireDocument, openVerification, performNavigation, isStopped,
  sendCommand = sendChromeCommand, readAsset = readChromeAsset, frameInspectionDriver,
}) {
  const { loadLayers } = getLayerLoader(readAsset);
  let current = primary;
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
    const { data } = await sendCommand(target, "Page.captureScreenshot", {
      format: "jpeg", quality: 55, fromSurface: true, captureBeyondViewport: false,
    });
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
    const binding = { tabId: target.tabId, documentId: before.documentId, url: before.url };
    const { framePath = [], shadowHosts = [] } = options;
    const unavailableFrame = () => inspectionError("BROWSER_INSPECTION_FRAME_UNAVAILABLE", "The requested same-origin frame is unavailable.");
    if (framePath.length && !frameInspectionDriver) throw unavailableFrame();
    const scoped = framePath.length > 0 || shadowHosts.length > 0;
    const resolveFrame = () => frameInspectionDriver.resolveFrame(target, framePath).catch(error => {
      throw error.code === "FRAME_DOCUMENT_STALE" ? stale() : unavailableFrame();
    });
    const frame = framePath.length ? await resolveFrame() : undefined;
    let inspection;
    if (options.accessibility) {
      try {
        const { nodes } = await sendCommand(target, "Accessibility.getFullAXTree", { frameId: frame?.frameId ?? target.frameId });
        if (!Array.isArray(nodes)) throw new Error("Chrome did not return an accessibility tree.");
        inspection = { accessibility: accessibleControls(nodes, options.query, options.limit) };
      } catch {
        inspection = { accessibilityUnavailable: true };
      }
    } else {
      const expression = `(${inspectVisibleDocument})(${JSON.stringify(options)})`;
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
        throw inspectionError("BROWSER_INSPECTION_DOM_UNAVAILABLE", "Chrome could not read the requested DOM scope.");
      }
      if (inspection?.invalidSelector) throw inspectionError("BROWSER_INSPECTION_INVALID_SELECTOR", "The document inspection CSS selector is invalid.");
      if (inspection?.shadowScopeUnavailable) throw inspectionError("BROWSER_INSPECTION_SHADOW_UNAVAILABLE", "The requested open shadow root is unavailable.");
      if (!Array.isArray(inspection?.elements)) throw inspectionError("BROWSER_INSPECTION_DOM_UNAVAILABLE", "Chrome could not read the requested DOM scope.");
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

  function reviewedDriver(target, definition) {
    const { candidate } = definition;
    if (!frameInspectionDriver) throw new Error("The reviewed tool needs a frame-aware browser host.");
    const driver = frameInspectionDriver;
    const frameVersion = `candidate-${candidate.sha256}-${candidate.reviewedToolSha256}`;
    let landingTarget;
    return {
      readBinding: () => readBinding(target),
      resolveFrame: (framePath, realm) => driver.resolveFrame(target, framePath, realm === "execution" ? frameVersion : realm),
      listScopes: (frame, descriptor) => driver.listNodeIds(target, frame,
        `(${listReviewedScopeNodes})(${JSON.stringify(descriptor)})`),
      readCheck: (frame, check, salt, scopeId) => driver.evaluate(target, frame,
        `(${readScopedCheck})(${JSON.stringify(check)},${JSON.stringify(salt)}${scopeId === undefined ? "" : ", scopeRoot"})`, { scopeId }),
      async invoke(frame, { artifact, tool, input, checks, navigation, navigating, workflow, scopeId }) {
        if (artifact.reviewedTool.executionFormat === HOST_STAGE_FORMAT) {
          definition.compiled ??= compileHostStage(artifact.source, parse);
          let navigationInterruption;
          const result = await runHostStage(definition.compiled, {
            input, workflow, tool, checks,
            async operation(kind, descriptor, value) {
              if (kind === "read") {
                if (tool.openScope) throw new Error("The opening action has not bound its reviewed scope yet.");
                const witness = await driver.resolveFrame(target, descriptor.framePath || [], "witness");
                return driver.evaluate(target, witness,
                  `(${readScopedCheck})(${JSON.stringify(descriptor)},${JSON.stringify(witnessSalt)}${scopeId === undefined ? "" : ", scopeRoot"})`, { scopeId });
              }
              const payload = { tool, checks, navigation, workflow, operation: { kind, fieldKey: descriptor.fieldKey, value } };
              try {
                const receipt = await performHostStageCdpAction({
                  evaluate: expression => driver.evaluate(target, frame, expression, { navigating, scopeId }),
                  send: (method, arguments_) => sendCommand(target, method, arguments_),
                  payload, scopeId,
                });
                if (receipt?.ok !== true || receipt.attempts) {
                  throw new Error("Chrome blocked the reviewed browser operation.");
                }
              } catch (error) {
                if (navigating && /execution context was destroyed|cannot find context with specified id|inspected target navigated or closed/iu.test(error.message)) {
                  navigationInterruption = error;
                }
                throw error;
              }
            },
          });
          if (navigationInterruption) throw navigationInterruption;
          return result;
        }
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
    const proof = await browserSession.invokeReviewedTool({
      artifact: candidate, input, operationId: params.operationId, expectedBinding: params.binding,
      authority: { mode: verifying ? "preview" : "active", sha256: candidate.sha256,
        reviewedToolSha256: candidate.reviewedToolSha256,
        ...(verifying && { input: acceptance.input, choiceIds: acceptance.choiceIds }) },
      navigation: params.navigation, driver,
      allowPreviewResume: phase === "preview" && params.allowPreviewResume === true,
      resumePreflight: phase === "preview" && params.resumePreflight === true,
      startStage: params.startStage,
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
      status: proof.status === "verified" ? "passed"
        : ["uncertain", "preflight_retry", "preflight_blocked"].includes(proof.status) ? proof.status : "failed",
      checks: proof.checks || [], reason: proof.code,
      ...(proof.workflow && { workflow: proof.workflow }),
      ...(proof.failedStage && { failedStage: proof.failedStage }),
      ...(proof.failedCheck && { failedCheck: proof.failedCheck }),
      ...(["blocked", "preflight_retry", "preflight_blocked"].includes(proof.status) && { stage: "preconditions", code: proof.code }),
      browserSessionRevision, reviewedToolSha256: candidate.reviewedToolSha256,
    });
  }

  function reviewedOutput(proof, target) {
    return {
      ...(proof.browserBinding?.documentId && { binding: proof.browserBinding }), runtimeIdentity: hostRuntimeIdentity,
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

  async function invokeReviewedTool(params) {
    const live = await readBinding(current);
    if (!params.binding || ["tabId", "documentId", "url"].some(key => params.binding[key] !== live[key])) {
      throw new Error("The reviewed tool targets a different browser document.");
    }
    const { input, reviewedArtifact } = params;
    const definition = reviewedDefinitions(current, live.url).find(({ candidate }) =>
      candidate.requiredToolName === params.name && sameReviewedArtifact(candidate, reviewedArtifact));
    if (!definition) throw new Error("The requested reviewed tool is unavailable in this browser document.");
    if (fresh && (fresh.definition !== definition || !sameJson(input, fresh.acceptance.input) ||
        fresh.reviewedEffect && fresh.reviewedEffect.operationId !== params.operationId)) {
      throw new Error("Fresh verification must repeat the exact approved candidate action once.");
    }
    const { candidate } = definition;
    const { proof, target: landing } = await runReviewed(current, definition, input, params, "action");
    if (fresh && proof.status === "verified") fresh.reviewedEffect = { operationId: params.operationId };
    return { ...reviewedOutput(proof, landing), execution: reviewedExecution(candidate, proof, params.operationId) };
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
          navigation.transitions !== undefined || typeof params.operationId !== "string" ||
          !params.operationId || navigation.from.operationId !== params.operationId)) {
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

    browserSession.invalidate();
    const evaluateInScope = (expression, navigating = false) => frame
      ? frameInspectionDriver.evaluate(target, frame, expression, { navigating })
      : evaluate(target, contextId, expression, navigating);
    const expression = `(${runScopedBrowserAction})(${JSON.stringify({
      action, expectedUrl: frame?.url ?? binding.url, origin: target.origin, protectedFields,
    })})`;
    try {
      const outcome = await executeBound(target, navigation?.from ?? binding, navigation,
        navigating => evaluateInScope(expression, navigating));
      const live = await readBinding(target);
      const actionResult = outcome.confirmedNavigation ? { ok: true } : outcome.result;
      if (typeof actionResult?.ok !== "boolean") throw new Error("Chrome returned no action result.");
      let targetResolution;
      if (actionResult.code === "BROWSER_INTERACTION_TARGET_AMBIGUOUS" && target === current && matchesBinding(live)) {
        try {
          const { selector, shadowHosts } = action;
          const options = { selector, shadowHosts, limit: TARGET_RESOLUTION_LIMIT };
          const inspection = await evaluateInScope(`location.href === ${JSON.stringify(frame?.url ?? binding.url)}
            ? (${inspectVisibleDocument})(${JSON.stringify(options)}) : null`);
          if (target === current && matchesBinding(await readBinding(target))) {
            targetResolution = scopedTargetResolution(inspection, action);
          }
        } catch {
          // The action was already blocked. A stale or unavailable scope cannot add candidates.
        }
      }
      return { ...receipt(actionResult, live),
        ...(targetResolution && { targetResolution }),
        ...(outcome.navigation && { navigation: outcome.navigation }),
        ...(outcome.target && { target: outcome.target }) };
    } catch {
      return receipt({ ok: false, uncertain: true, code: "BROWSER_ACTION_RECEIPT_UNAVAILABLE" });
    }
  }

  async function recoverVerification(operationId, scopeConfirmed) {
    const unknown = { recoveryId: operationId, status: "unknown", checks: [] };
    const reviewed = reviewedAttempts.get(operationId);
    if (reviewed?.target === current) {
      const proof = await browserSession.recover(operationId, { scopeConfirmed });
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

  return {
    invalidate(event) {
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
      if (method === "recover_verification") return recoverVerification(params.operationId, params.scopeConfirmed === true);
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
      if (typeof params.teaching === "boolean") teaching = params.teaching;
      if (method === "run_reviewed_tool") return invokeReviewedTool(params);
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
        const existing = params.verification === true ? undefined : loadedDefinitions(current).get(candidate?.adapterId);
        const definition = existing && sameJson(existing.candidate, candidate) && sameJson(existing.acceptance, acceptance)
          ? existing : { candidate, acceptance };
        if (!frameInspectionDriver) throw new Error("The reviewed tool needs a frame-aware browser host.");
        const binding = await readBinding(current);
        definition.compiled = await validateCandidate(candidate, binding.url, acceptance);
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
          definition.compiled = await validateCandidate(candidate, binding.url, acceptance);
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
      throw new Error("Unsupported Chrome host operation.");
    },
  };
}
