import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BROWSER_SESSION_REVISION, HOST_STAGE_FORMAT, REVIEWED_WORKFLOW_REVISION, compileHostStage,
  createBrowserSession, createWorkflowFrameDriver, readScopedCheck, validateReviewedArtifact,
} from "../../../packages/page-runtime/src/browser-session.js";
import { PAGE_RUNTIME_ABI, PAGE_RUNTIME_IDENTITY_VERSION } from "../../../packages/page-runtime/src/catalog.js";
import { createHostStageCdpDriver } from "../../../packages/page-runtime/src/host-stage-cdp.js";
import {
  PAGE_RUNTIME_AGGREGATE_ADAPTER_SCRIPT_FILES, PAGE_RUNTIME_PRELUDE_SCRIPT_FILES, PAGE_RUNTIME_TAIL_SCRIPT_FILES,
} from "../../../packages/page-runtime/src/layers.js";
import {
  TARGET_RESOLUTION_LIMIT, accessibleControls, inspectVisibleDocument, inspectionRequest, scopedTargetResolution,
} from "../../extension-host/src/background/runtime/codexDocumentInspection.js";
import {
  runScopedBrowserAction, scopedInteractionRequest,
} from "../../extension-host/src/background/runtime/codexBrowserInteraction.js";
import { browserEffectRequest, readBrowserEffect } from "../../extension-host/src/background/runtime/codexBrowserEffect.js";
import { createLegacyReviewedDriver, legacyReviewedFiles, validateLegacyReviewedSource } from "./legacyReviewedTool.js";
import { repoRoot } from "./paths.js";

export async function loadPageTools({ sourceDir = join(repoRoot, "packages/page-runtime/src"), parse } = {}) {
  const files = [...PAGE_RUNTIME_PRELUDE_SCRIPT_FILES, ...Object.values(PAGE_RUNTIME_AGGREGATE_ADAPTER_SCRIPT_FILES),
    ...PAGE_RUNTIME_TAIL_SCRIPT_FILES];
  const sources = await Promise.all(files.map(file => readFile(join(sourceDir, file), "utf8")));
  const runtimeIdentity = Object.freeze({
    runtimeAbi: PAGE_RUNTIME_ABI, runtimeVersion: PAGE_RUNTIME_IDENTITY_VERSION,
    runtimeDigest: createHash("sha256").update(sources.join("\n;\n")).digest("hex"),
    browserSessionRevision: BROWSER_SESSION_REVISION, reviewedWorkflowRevision: REVIEWED_WORKFLOW_REVISION,
  });
  const parseSource = parse || (await import("acorn")).parse;
  const assets = new Map(files.map((file, index) => [file, sources[index]]));
  const compatibilitySource = legacyReviewedFiles.map(file => {
    const source = assets.get(file);
    if (!source) throw new Error("A reviewed compatibility asset is missing from the runtime identity.");
    return source;
  }).join("\n;\n");
  return { runtimeIdentity, createCodexPageRuntime: options => createPageTools({
    ...options, parse: parseSource, runtimeIdentity, compatibilitySource,
  }) };
}

function sameBinding(left, right) {
  return ["tabId", "documentId", "url"].every(key => left?.[key] === right?.[key]);
}

function exactArtifact(candidate, reference) {
  return candidate && ["draftId", "sha256", "reviewedToolSha256"].every(key => candidate[key] === reference?.[key]);
}

function createPageTools({
  primary, requireDocument, performNavigation, sendCommand, isStopped, runtimeIdentity, parse, compatibilitySource,
}) {
  const browserSession = createBrowserSession();
  const loaded = new Map();
  const uncertain = new Map();
  const salt = crypto.randomUUID();
  const frames = createWorkflowFrameDriver({ requireDocument, sendCommand });
  const navigate = (policy, binding, dispatch) =>
    performNavigation(primary, { ...policy, from: { ...policy.from, ...binding } }, () => dispatch(true), { reviewed: true });
  const hostStageDriver = createHostStageCdpDriver({
    send: (method, params) => sendCommand(primary, method, params),
    tabId: primary.tabId,
    parse,
    navigate,
  });

  async function readBinding() {
    const { tabId, documentId, url } = await requireDocument();
    return { tabId, documentId, url };
  }

  async function validateCandidate(candidate, binding) {
    if (!candidate?.reviewedTool ||
        ["runtimeAbi", "runtimeVersion", "runtimeDigest", "browserSessionRevision"]
          .some(key => candidate[key] !== runtimeIdentity[key]) ||
        new URL(binding.url).origin !== candidate.origin || !await validateReviewedArtifact(candidate)) {
      throw new Error("The reviewed artifact is incompatible with the selected Browserbase runtime.");
    }
    if (candidate.reviewedTool.executionFormat === HOST_STAGE_FORMAT) compileHostStage(candidate.source, parse);
    else validateLegacyReviewedSource(candidate, parse);
  }

  function reviewedOutput(candidate, proof, operationId, verify) {
    const paused = ["needs_input", "needs_recovery"].includes(proof.status);
    const output = {
      binding: proof.browserBinding, runtimeIdentity,
      ...(proof.navigation && { navigation: proof.navigation }),
      ...(proof.workflow && { workflow: proof.workflow }),
    };
    const details = { checks: proof.checks, browserSessionRevision: BROWSER_SESSION_REVISION,
      reviewedToolSha256: candidate.reviewedToolSha256,
      ...(proof.code && { code: proof.code }), ...(proof.failedStage && { failedStage: proof.failedStage }),
      ...(proof.nextStage && { nextStage: proof.nextStage }),
      ...(proof.status === "uncertain" && { uncertain: true, recoveryId: operationId }),
    };
    if (verify) return { ...output, verification: {
      ...details, sha256: candidate.sha256, status: proof.status === "verified" ? "passed" : proof.status,
      passed: proof.status === "verified", toolName: candidate.requiredToolName,
    } };
    return { ...output, execution: {
      ...details, ok: proof.ok, adapterSha256: candidate.sha256,
      ...(paused && { status: proof.status, continuationId: proof.continuationId }),
      ...(proof.choices && { choices: proof.choices }),
      results: [{ action: { type: candidate.requiredToolName }, result: { ok: proof.ok,
        ...(proof.code && { code: proof.code }), ...(proof.data?.length && { data: proof.data }),
      } }],
    } };
  }

  async function runReviewed(params, verify) {
    const binding = await readBinding();
    if (!sameBinding(params.binding, binding)) throw new Error("This site tool targets a different browser document.");
    const candidate = verify ? params.candidate : loaded.get(params.name);
    if (verify) await validateCandidate(candidate, binding);
    else if (!exactArtifact(candidate, params.reviewedArtifact)) throw new Error("Load the exact approved adapter first.");
    const { acceptance } = params;
    if (verify && (!acceptance || acceptance.toolName !== candidate.requiredToolName ||
        acceptance.requiredCapability !== candidate.requiredCapability)) throw new Error("Supply exact candidate acceptance.");
    const { operationId } = params;
    const driver = candidate.reviewedTool.executionFormat === HOST_STAGE_FORMAT ? hostStageDriver
      : createLegacyReviewedDriver({
        candidate, target: primary, frames, readBinding, navigate, compatibilitySource,
        async terminate(frame) {
          await frames.requireBinding(primary, frame);
          await sendCommand(primary, "Runtime.terminateExecution");
        },
      });
    const proof = await browserSession.invokeReviewedTool({
      artifact: candidate, input: verify ? acceptance.input : params.input, expectedBinding: binding, operationId,
      authority: { mode: verify ? "preview" : "active", sha256: candidate.sha256,
        reviewedToolSha256: candidate.reviewedToolSha256,
        ...(verify && { input: acceptance.input, choiceIds: acceptance.choiceIds }) },
      navigation: params.navigation, driver, startStage: params.startStage,
    });
    if (proof.status === "uncertain") uncertain.set(operationId, { candidate, verify });
    else uncertain.delete(operationId);
    return reviewedOutput(candidate, proof, operationId, verify);
  }

  async function inspect(params) {
    const options = inspectionRequest(params);
    const binding = await readBinding();
    if (options.accessibility) {
      const frame = options.framePath?.length ? await frames.resolveFrame(primary, options.framePath, "inspection") : undefined;
      const { nodes } = await sendCommand(primary, "Accessibility.getFullAXTree", { frameId: frame?.frameId ?? primary.frameId });
      if (frame) await frames.requireBinding(primary, frame);
      else if (!sameBinding(await readBinding(), binding)) throw new Error("Browserbase did not inspect the bound document.");
      return { binding, accessibility: accessibleControls(nodes, options.query, options.limit) };
    }
    const frame = await frames.resolveFrame(primary, options.framePath || [], "inspection");
    const result = await frames.evaluate(primary, frame, `(${inspectVisibleDocument})(${JSON.stringify({
      ...options, controls: true,
    })})`);
    await frames.requireBinding(primary, frame);
    return { binding, ...result };
  }

  async function inspectEffect(params) {
    const checks = browserEffectRequest(params);
    const binding = await readBinding();
    if (!sameBinding(binding, params.binding)) throw new Error("This effect inspection targets a different document.");
    const results = [];
    for (const { framePath, ...check } of checks) {
      const frame = await frames.resolveFrame(primary, framePath, "effect");
      const reading = await frames.evaluate(primary, frame,
        `(${readBrowserEffect})(${JSON.stringify(check)},${JSON.stringify(salt)},(${readScopedCheck}))`);
      results.push({ ...reading, scopeBinding: { frameId: frame.frameId, loaderId: frame.loaderId, url: frame.url } });
    }
    return { operationId: params.operationId, binding, checks: results };
  }

  async function interact(params) {
    const action = scopedInteractionRequest(params.action);
    const binding = await readBinding();
    if (!sameBinding(binding, params.binding) || browserSession.hasUncertainWrite) {
      throw new Error("This browser action targets an unavailable document.");
    }
    const frame = await frames.resolveFrame(primary, action.framePath, "interaction");
    const expression = `(${runScopedBrowserAction})(${JSON.stringify({
      action, expectedUrl: frame.url, origin: primary.origin, protectedFields: params.protectedFields || [],
    })})`;
    const dispatch = navigating => frames.evaluate(primary, frame, expression, { navigating });
    const output = params.navigation
      ? await performNavigation(primary, params.navigation, () => dispatch(true))
      : { result: await dispatch(false) };
    const item = output.confirmedNavigation ? { ok: true } : output.result;
    const live = await readBinding();
    let targetResolution;
    if (item?.code === "BROWSER_INTERACTION_TARGET_AMBIGUOUS" && sameBinding(live, binding)) {
      const { selector, framePath, shadowHosts } = action;
      // The frame driver rechecks the same document, frame, and realm after this read.
      const inspection = await frames.evaluate(primary, frame, `(${inspectVisibleDocument})(${JSON.stringify({
        selector, shadowHosts, limit: TARGET_RESOLUTION_LIMIT,
      })})`).catch(() => undefined);
      targetResolution = scopedTargetResolution(inspection, { framePath, shadowHosts });
    }
    return { binding: live, runtimeIdentity,
      execution: { ...item, ok: item?.ok === true, results: [{ action: { type: action.type }, result: item }] },
      ...(targetResolution && { targetResolution }),
      ...(output.navigation && { navigation: output.navigation }),
    };
  }

  return {
    close: () => browserSession.close(),
    async handle(method, params) {
      if (isStopped()) throw new Error("The Browserbase operation stopped.");
      if (method === "run_reviewed_tool" || method === "verify_candidate") return runReviewed(params, method === "verify_candidate");
      if (method === "recover_verification") {
        const recoveryId = params.operationId;
        const previous = uncertain.get(recoveryId);
        const proof = previous && await browserSession.recover(recoveryId, { scopeConfirmed: params.scopeConfirmed === true });
        if (!proof?.ok) return { recoveryId, status: "unknown", checks: proof?.checks || [] };
        uncertain.delete(recoveryId);
        return { ...reviewedOutput(previous.candidate, proof, recoveryId, previous.verify),
          recoveryId, status: "confirmed", checks: proof.checks };
      }
      return browserSession.run(async () => {
        if (method === "load_adapter") {
          const { candidate } = params;
          await validateCandidate(candidate, await readBinding());
          loaded.set(candidate.requiredToolName, candidate);
          return { mounted: true, adapterSha256: candidate.sha256 };
        }
        if (method === "unload_adapter") {
          if (loaded.get(params.toolName)?.sha256 === params.sha256) loaded.delete(params.toolName);
          return { unloaded: true };
        }
        if (method === "inspect_document") return inspect(params);
        if (method === "inspect_browser_effect") return inspectEffect(params);
        if (method === "interact_browser") return interact(params);
        if (method === "capture_screenshot") {
          await requireDocument();
          const { data } = await sendCommand(primary, "Page.captureScreenshot", { format: "jpeg", quality: 60 });
          await requireDocument();
          if (typeof data !== "string" || data.length > 2_500_000) throw new Error("The selected screenshot is unavailable.");
          return { mimeType: "image/jpeg", data };
        }
        throw new Error("This command is unavailable on Browserbase.");
      });
    },
  };
}
