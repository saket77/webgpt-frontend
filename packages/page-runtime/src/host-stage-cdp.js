import { HOST_STAGE_FORMAT, compileHostStage, runHostStage } from "./host-stage.js";
import { createWorkflowFrameDriver } from "./workflow-frame-driver.js";
import { listReviewedScopeNodes, readScopedCheck, runReviewedHandler } from "./reviewed-tool-page.js";

// Browser-side preparation guards the unique committed target. The native
// command changes only text and never presses a key or activates a control.
export async function performHostStageCdpAction({ evaluate, send, payload, scopeId }) {
  const nativeFillToken = payload.operation.kind === "fill" ? crypto.randomUUID() : undefined;
  const root = scopeId === undefined ? "" : ", scopeRoot";
  const result = await evaluate(`(${runReviewedHandler})(${JSON.stringify({ ...payload, nativeFillToken })}${root})`);
  if (!result?.nativeFillReady) return result;

  const lease = "globalThis.__webgptNativeFill";
  const token = JSON.stringify(nativeFillToken);
  try {
    if (!result.ok || result.attempts || !await evaluate(`${lease}?.ready(${token}) === true`)) {
      throw new Error("The reviewed editor no longer has focus.");
    }
    await send("Input.insertText", { text: payload.operation.value });
    if (!await evaluate(`${lease}?.finish(${token}) === true`)) {
      throw new Error("Chrome did not confirm trusted input in the reviewed editor.");
    }
  } catch (error) {
    await evaluate(`${lease}?.finish(${token}) === true`).catch(() => {});
    throw error;
  }
  return result;
}

// The caller supplies only an authorized, page-scoped CDP connection.
export function createHostStageCdpDriver({ send, tabId, parse, navigate }) {
  const target = { tabId };
  const salt = crypto.randomUUID();
  const sourceByArtifact = new WeakMap();

  async function readBinding() {
    const { frameTree } = await send("Page.getFrameTree");
    const frame = frameTree?.frame;
    if (!frame?.id || !frame.loaderId) throw new Error("The selected page is unavailable.");
    const url = new URL(frame.url + (frame.urlFragment || ""));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("The selected page is outside the browser scope.");
    }
    target.frameId = frame.id;
    target.origin = url.origin;
    return { tabId, documentId: frame.loaderId, url: url.href };
  }

  const frames = createWorkflowFrameDriver({
    requireDocument: readBinding,
    sendCommand: (_target, method, parameters) => send(method, parameters),
  });
  const resolveFrame = (path, realm) => frames.resolveFrame(target, path, realm);
  const listScopes = (frame, descriptor) => frames.listNodeIds(target, frame,
    `(${listReviewedScopeNodes})(${JSON.stringify(descriptor)})`);
  const readCheck = (frame, check, witnessSalt = salt, scopeId) => frames.evaluate(target, frame,
    `(${readScopedCheck})(${JSON.stringify(check)},${JSON.stringify(witnessSalt)}${scopeId === undefined ? "" : ", scopeRoot"})`, { scopeId });

  async function invoke(frame, { artifact, tool, input, checks, navigation, navigating, workflow, scopeId }) {
    if (artifact.reviewedTool.executionFormat !== HOST_STAGE_FORMAT) throw new Error("The artifact requires another driver.");
    let program = sourceByArtifact.get(artifact);
    if (!program) {
      program = compileHostStage(artifact.source, parse);
      sourceByArtifact.set(artifact, program);
    }
    return runHostStage(program, {
      input, workflow, tool, checks,
      async operation(kind, descriptor, value) {
        if (kind === "read") {
          if (tool.openScope) throw new Error("The opening action has not bound its reviewed scope yet.");
          return readCheck(await resolveFrame(descriptor.framePath || [], "witness"), descriptor, salt, scopeId);
        }
        const payload = { tool, checks, navigation, workflow, operation: { kind, fieldKey: descriptor.fieldKey, value } };
        const result = await performHostStageCdpAction({
          evaluate: expression => frames.evaluate(target, frame, expression, { navigating, scopeId }),
          send, payload, scopeId,
        });
        if (!result?.ok || result.attempts) throw new Error("The host blocked the reviewed operation.");
      },
    });
  }

  async function observeLanding(_policy, from, dispatch) {
    let result;
    try { result = await dispatch(true); } catch { /* The selected page can replace the execution context. */ }
    const deadline = Date.now() + 3_000;
    do {
      const to = await readBinding().catch(() => undefined);
      if (to && (to.documentId !== from.documentId || to.url !== from.url)) {
        return { result, navigation: { from, to } };
      }
      if (result?.ok === false && !result.dispatched) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    return { result };
  }
  return { readBinding, resolveFrame, listScopes, readCheck, invoke, navigate: navigate || observeLanding };
}
