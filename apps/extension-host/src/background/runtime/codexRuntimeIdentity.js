import { BROWSER_SESSION_REVISION, REVIEWED_WORKFLOW_REVISION } from "@webgpt-mundhada/page-runtime/browser-session";
import { PAGE_RUNTIME_DIGEST, PAGE_RUNTIME_IDENTITY_VERSION } from "./contentScriptFiles.js";

export const runtimeIdentity = Object.freeze({
  runtimeAbi: "webgpt-page-runtime-iife-v1",
  runtimeVersion: PAGE_RUNTIME_IDENTITY_VERSION,
  runtimeDigest: PAGE_RUNTIME_DIGEST,
});
export const chromeRuntimeIdentity = Object.freeze({
  ...runtimeIdentity,
  browserSessionRevision: BROWSER_SESSION_REVISION,
  reviewedWorkflowRevision: REVIEWED_WORKFLOW_REVISION,
});
