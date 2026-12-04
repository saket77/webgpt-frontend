import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "./paths.js";

const defaultExtensionDir = join(repoRoot, "apps", "extension-host", "dist-extension");
const hostMethods = new Set([
  "observe", "capture_screenshot", "check_candidate_source", "load_adapter", "unload_adapter",
  "verify_candidate", "run_actions",
]);
const readActions = new Set(["wait", "extract"]);
const witnessedMethods = new Set(["run_actions", "verify_candidate"]);
const interruptionMessages = {
  BROWSERBASE_DOCUMENT_CHANGED: "The selected Browserbase document changed. Start a new chat on the current page.",
  BROWSERBASE_DOCUMENT_UNAVAILABLE: "The selected Browserbase document is no longer available.",
  BROWSERBASE_VERIFICATION_UNCERTAIN: "The Browserbase operation ended without a certain receipt. See the run evidence.",
};

export async function loadCodexPageRuntime({ extensionDir = defaultExtensionDir } = {}) {
  let manifest;
  let runtime;
  let digest;
  const assets = new Map();
  const builtModule = file => import(pathToFileURL(join(extensionDir, "background", "runtime", file)).href);
  try {
    manifest = await builtModule("contentScriptFiles.js");
    const files = [
      ...manifest.PAGE_RUNTIME_PRELUDE_SCRIPT_FILES,
      ...Object.values(manifest.PAGE_RUNTIME_ADAPTER_SCRIPT_FILES),
      ...manifest.PAGE_RUNTIME_TAIL_SCRIPT_FILES,
    ];
    const sources = await Promise.all(files.map(file => readFile(join(extensionDir, file), "utf8")));
    files.forEach((file, index) => assets.set(file, sources[index]));
    digest = createHash("sha256").update(sources.join("\n;\n")).digest("hex");
    runtime = await builtModule("codexPageRuntime.js");
  } catch {
    throw new Error("The built Chrome verifier is unavailable. Run npm run build.");
  }

  const { runtimeIdentity, createCodexPageRuntime, codexHostTransportVersion, resolveAndMountAdapters } = runtime;
  if (codexHostTransportVersion !== 1) {
    throw new Error("The built Chrome verifier lacks the supported host transport. Run npm run build.");
  }
  if (typeof createCodexPageRuntime !== "function" || !manifest.PAGE_RUNTIME_VERSION ||
      manifest.PAGE_RUNTIME_DIGEST !== digest || runtimeIdentity?.runtimeDigest !== digest ||
      runtimeIdentity?.runtimeVersion !== manifest.PAGE_RUNTIME_VERSION ||
      runtimeIdentity?.runtimeAbi !== "webgpt-page-runtime-iife-v1") {
    throw new Error("The built Chrome verifier runtime digest or identity does not match. Rebuild the extension.");
  }
  return {
    createCodexPageRuntime,
    resolveAndMountAdapters,
    runtimeIdentity,
    readAsset(file) {
      if (!assets.has(file)) throw new Error("The requested page runtime asset was not verified.");
      return assets.get(file);
    },
  };
}

function pageUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url : null;
}

function interruption(code) {
  return Object.assign(new Error(interruptionMessages[code]), { code });
}

function isReadOnly(candidate) {
  return Array.isArray(candidate?.allowedEffects) && candidate.allowedEffects.length === 1 && candidate.allowedEffects[0] === "read" &&
    !candidate.navigationTransitions?.length && !candidate.candidateNavigationTransitions?.length;
}

function uncertainReceipt(result, code) {
  return {
    ...result,
    ...(result.verification && { verification: { ...result.verification, passed: false, status: "uncertain", uncertain: true,
      reason: result.verification.uncertain && result.verification.reason || code } }),
    ...(result.execution && { execution: { ...result.execution, ok: false, uncertain: true,
      code: result.execution.uncertain && result.execution.code || code } }),
  };
}

export async function bindBrowserbaseCodexHost({ browser, url, runtime, signal, goal, tabId = 0 }) {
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
  let cdp;
  try {
    cdp = await page.context().newCDPSession(page);
  } catch {
    signal?.throwIfAborted();
    throw interruption("BROWSERBASE_DOCUMENT_UNAVAILABLE");
  }

  let binding;
  let changed = false;
  let ending;
  let closing;
  let tools = new Set();
  function onFrame({ frame }) {
    if (!frame.parentId) changed = true;
  }
  function onHistory({ frameId }) {
    if (frameId === binding?.frameId) changed = true;
  }
  function close() {
    if (closing) return closing;
    signal?.removeEventListener("abort", close);
    cdp.off("Page.frameNavigated", onFrame);
    cdp.off("Page.navigatedWithinDocument", onHistory);
    closing = cdp.detach().catch(() => {});
    return closing;
  }
  signal?.addEventListener("abort", close, { once: true });

  async function sendCommand(_target, method, params) {
    signal?.throwIfAborted();
    if (closing) throw interruption("BROWSERBASE_DOCUMENT_UNAVAILABLE");
    try {
      return await cdp.send(method, params);
    } catch {
      signal?.throwIfAborted();
      // Playwright errors may contain its connection details.
      throw interruption("BROWSERBASE_DOCUMENT_UNAVAILABLE");
    }
  }
  async function readDocument() {
    const { frameTree } = await sendCommand(null, "Page.getFrameTree");
    const frame = frameTree?.frame;
    const current = pageUrl(frame?.url);
    if (!current || !frame?.id || !frame.loaderId) throw interruption("BROWSERBASE_DOCUMENT_UNAVAILABLE");
    if (frame.urlFragment) current.hash = frame.urlFragment;
    return { tabId, frameId: frame.id, documentId: frame.loaderId, origin: current.origin, url: current.href };
  }
  async function requireDocument() {
    if (changed) throw interruption("BROWSERBASE_DOCUMENT_CHANGED");
    const actual = await readDocument();
    if (changed || actual.frameId !== binding.frameId || actual.documentId !== binding.documentId || actual.url !== binding.url) {
      throw interruption("BROWSERBASE_DOCUMENT_CHANGED");
    }
    return actual;
  }

  try {
    await sendCommand(null, "Page.enable");
    binding = Object.freeze(await readDocument());
    if (!selectedUrl || binding.url !== selectedUrl.href) throw interruption("BROWSERBASE_DOCUMENT_CHANGED");
    cdp.on("Page.frameNavigated", onFrame);
    cdp.on("Page.navigatedWithinDocument", onHistory);
    const verifier = runtime.createCodexPageRuntime({
      primary: binding, goal, requireDocument, sendCommand, readAsset: runtime.readAsset,
      isStopped: () => Boolean(ending || closing || signal?.aborted),
    });

    async function host(method, params = {}) {
      if (ending) throw ending;
      signal?.throwIfAborted();
      if (!hostMethods.has(method) || params.navigation || params.verification === true ||
          (method === "load_adapter" && !isReadOnly(params.candidate)) ||
          (method === "verify_candidate" && !isReadOnly(params.scope)) ||
          (method === "run_actions" && (!Array.isArray(params.actions) || params.actions.some(action =>
            !action || (!readActions.has(action.type) && !tools.has(action.type)))))) {
        throw new Error("This Browserbase chat supports read-only tools on its selected document.");
      }

      let result;
      let dispatched = false;
      try {
        await requireDocument();
        dispatched = true;
        result = await verifier.handle(method, params);
        await requireDocument();
        if (result.verification?.uncertain || result.execution?.uncertain || result.postObservationUnavailable ||
            result.verification?.status === "uncertain" || result.execution?.executionStatus === "uncertain") {
          throw interruption("BROWSERBASE_VERIFICATION_UNCERTAIN");
        }
      } catch (error) {
        if (!Object.hasOwn(interruptionMessages, error?.code)) throw error;
        ending = error;
        if (dispatched && witnessedMethods.has(method)) {
          error.uncertain = true;
          if (result?.verification || result?.execution) return uncertainReceipt(result, error.code);
        }
        throw error;
      }
      if (result.mountedTools) tools = new Set(result.mountedTools.map(tool => tool.name));
      if (method === "unload_adapter") tools.delete(params.toolName);
      return result;
    }

    return { binding, host, close };
  } catch (error) {
    await close();
    throw error;
  }
}
