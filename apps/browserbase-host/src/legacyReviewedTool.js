import { readScopedCheck, runReviewedHandler } from "../../../packages/page-runtime/src/browser-session.js";
import {
  assertScopedAdapterSource, validAdapterId, validCapabilityId, validOperationName,
} from "../../extension-host/src/background/runtime/codexArtifactPolicy.js";

export const legacyReviewedFiles = [
  "content-scripts/connectorTools.js",
  "content-scripts/adapters/registry.js",
  "content-scripts/runner/domUtils.js",
  "content-scripts/runner/primitives.js",
];

const genericActions = new Set(["click", "fill", "press", "scroll", "wait", "extract", "goto"]);

export function validateLegacyReviewedSource(candidate, parse) {
  const { adapterId, requiredCapability, requiredToolName, reviewedTool, source, allowedEffects, allowedTools } = candidate;
  if (!validAdapterId(adapterId) || !validCapabilityId(requiredCapability) || !validOperationName(requiredToolName) ||
      typeof source !== "string" || Buffer.byteLength(source) > 160_000 || !Array.isArray(allowedTools) ||
      allowedTools.some(name => !validOperationName(name) || genericActions.has(name)) ||
      allowedEffects.some(effect => !["read", "write"].includes(effect))) {
    throw new Error("The legacy adapter does not match the reviewed source contract.");
  }
  const checks = reviewedTool.workflow?.stages.flatMap(stage => [...stage.checks, ...(stage.controls || [])]) ?? reviewedTool.checks;
  const fieldKeys = [...new Set(checks.map(check => check.fieldKey))];
  if (fieldKeys.length > 32) throw new Error("The legacy adapter has too many scoped fields.");
  assertScopedAdapterSource(source, parse, fieldKeys, { adapterId, requiredCapability, requiredToolName });
}

export function createLegacyReviewedDriver({
  candidate, target, frames, readBinding, navigate, compatibilitySource, terminate,
}) {
  const realm = `legacy-${candidate.sha256}-${candidate.reviewedToolSha256}`;
  return {
    readBinding,
    resolveFrame: (framePath, purpose) => frames.resolveFrame(target, framePath, purpose === "execution" ? realm : purpose),
    readCheck: (frame, check, salt) => frames.evaluate(target, frame,
      `(${readScopedCheck})(${JSON.stringify(check)},${JSON.stringify(salt)})`),
    async invoke(frame, { artifact, tool, input, checks, navigation, navigating, workflow }) {
      const action = { ...input, type: tool.name };
      const expression = `(() => {
        ${compatibilitySource}
        ;
        ${artifact.source}
        ;
        const provides = globalThis.WebGPTContentAdapters.getAdapterProvides(${JSON.stringify(artifact.adapterId)});
        const registered = globalThis.WebGPTConnectorTools.list();
        if (provides?.[${JSON.stringify(artifact.requiredCapability)}] !== ${JSON.stringify(tool.name)} ||
            !registered.includes(${JSON.stringify(tool.name)}) ||
            registered.some(name => !${JSON.stringify(artifact.allowedTools)}.includes(name))) {
          return { ok: false, dispatched: false, writes: [], attempts: 0, code: "ADAPTER_ROUTE_MISMATCH" };
        }
        return (${runReviewedHandler})(${JSON.stringify({ action, tool, checks, navigation, workflow })});
      })()`;
      let timer;
      let timedOut = false;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error("The reviewed tool exceeded its browser execution deadline."));
        }, 10_000);
      });
      try {
        return await Promise.race([frames.evaluate(target, frame, expression, { navigating }), deadline]);
      } catch (error) {
        if (timedOut) await terminate(frame).catch(() => {});
        await frames.evaluate(target, frame, "globalThis.__webgptCloseScopedTool?.()").catch(() => {});
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    navigate,
  };
}
