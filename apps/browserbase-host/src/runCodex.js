import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { connectPlaywrightBrowser } from "./browserbaseClient.js";
import { bindBrowserbaseCodexHost } from "./codexHost.js";
import { loadPageTools } from "./pageTools.js";
import { defaultLogsDir, repoRoot } from "./paths.js";

const defaultPlannerRoot = path.resolve(repoRoot, "../webgpt-backend");
const terminalControls = "Send a follow-up, type :stop to interrupt, :new for a new chat, or :quit to exit.";

export function loadLocalRunner(plannerRoot = process.env.WEBGPT_CODEX_PLANNER_ROOT || defaultPlannerRoot) {
  const localRequire = createRequire(path.resolve(plannerRoot, "package.json"));
  let entry;
  try {
    entry = localRequire.resolve("backend/codex-browser");
  } catch {
    throw new Error("Set WEBGPT_CODEX_PLANNER_ROOT to a webgpt-backend checkout with the Codex runner export.");
  }
  const runner = localRequire(entry);
  const { openCodexConversation } = runner;
  if (typeof openCodexConversation !== "function") {
    throw new Error("The configured planner checkout does not provide a compatible Codex runner.");
  }
  return runner;
}

function terminalText(value) {
  return String(value ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "");
}

export async function runCodexTerminal({
  goal, openChat, signal, input = process.stdin, output = process.stdout, logStream = process.stderr,
}) {
  if (signal?.aborted) return;
  const reader = createInterface({ input, crlfDelay: Infinity, terminal: false });
  let chat;
  let failure;

  function fail(error) {
    failure ??= error;
    reader.close();
  }

  function cancel() {
    reader.close();
  }

  async function begin(initialGoal) {
    const controller = new AbortController();
    const chatSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const run = { controller, hadTurn: false };
    const opened = await openChat({ goal: initialGoal, signal: chatSignal, emit(frame) {
      if (frame.type === "chat" && frame.message.role === "assistant") {
        output.write(`\n${terminalText(frame.message.text)}\n`);
      } else if (frame.type === "prompt") {
        run.prompt = frame.prompt.id;
        logStream.write(`\nCodex asks: ${terminalText(frame.prompt.message)}\n`);
      } else if (frame.type === "activity") {
        const { phase, label, detail } = frame.activity;
        logStream.write(`[${phase}] ${terminalText(label)}${detail ? ` · ${terminalText(detail)}` : ""}\n`);
      } else if (frame.type === "run" && frame.status === "idle") {
        logStream.write(`${terminalControls}\n`);
      }
    } });
    Object.assign(run, opened);
    chat = run;
    if (initialGoal) send(initialGoal);
  }

  function send(text) {
    if (text.length > 4_000) {
      logStream.write("Keep each Codex message within 4,000 characters.\n");
      return;
    }
    const current = chat;
    current.hadTurn = true;
    current.messageId = randomBytes(12).toString("hex");
    current.turn = Promise.resolve().then(() => current.conversation.turn(text, current.messageId)).catch(error => {
      if (!signal?.aborted && !current.controller.signal.aborted) {
        fail(current.conversation.signal?.reason || error);
      }
    }).finally(() => {
      current.messageId = undefined;
      current.turn = undefined;
      current.prompt = undefined;
    });
  }

  async function closeChat() {
    if (!chat) return;
    const current = chat;
    chat = undefined;
    const stopped = signal?.aborted || Boolean(current.turn) || !current.hadTurn;
    const status = failure ? "failed" : stopped ? "stopped" : "completed";
    current.controller.abort(new Error("The terminal Codex chat ended."));
    try {
      await current.turn;
      await current.conversation.close();
    } finally {
      try {
        const uncertain = failure?.code === "BROWSERBASE_OPERATION_UNCERTAIN";
        const timeline = current.conversation.trace.finish(status, { uncertain });
        logStream.write(`Timeline: ${timeline}\n`);
      } finally {
        await current.close();
      }
    }
  }

  reader.on("error", fail);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    await begin(goal);
    for await (const line of reader) {
      if (failure || signal?.aborted) break;
      const text = line.trim();
      if (!text) continue;
      if (text === ":quit") break;
      if (text === ":stop") {
        if (chat.messageId) chat.conversation.interrupt(chat.messageId);
        continue;
      }
      if (text === ":new") {
        if (chat.turn) {
          logStream.write("Finish the current turn before starting a new chat.\n");
          continue;
        }
        await closeChat();
        await begin("");
        logStream.write("New chat ready. Enter a goal.\n");
        continue;
      }
      if (chat.prompt) {
        try {
          chat.conversation.answer({ promptId: chat.prompt, text });
          chat.prompt = undefined;
        } catch (error) {
          logStream.write(`${terminalText(error.message)}\n`);
        }
      } else if (chat.turn) {
        logStream.write("Wait for the current Codex turn to finish.\n");
      } else {
        send(text);
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.close();
    await closeChat();
  }
  if (failure) throw failure;
}

export async function openBrowserbaseChat({ browser, url, goal, signal, emit, artifactsRoot, runner, runtime }) {
  const bound = await bindBrowserbaseCodexHost({ browser, url, signal, runtime, workerRuntime: runner });
  try {
    const runId = `codex_${randomBytes(12).toString("hex")}`;
    const conversation = runner.openCodexConversation({
      hostKind: "browserbase",
      runId,
      original: { ...bound.binding, goal },
      boundRuntimeIdentity: runtime.runtimeIdentity,
      profileId: runner.BROWSERBASE_PROFILE_ID,
      artifactsRoot,
      registryRoot: runner.resolveCodexArtifactsRoot(),
      signal,
      host: bound.host,
      runBrowserCell: bound.runBrowserCell,
      writePause: bound.writePause,
      emit,
    });
    return { conversation, runId, close: bound.close };
  } catch (error) {
    await bound.close();
    throw error;
  }
}

export async function loadBrowserbaseChat({ logsDir, plannerRoot } = {}) {
  return {
    runner: loadLocalRunner(plannerRoot),
    runtime: await loadPageTools(),
    artifactsRoot: path.resolve(logsDir || defaultLogsDir, "browserbase-codex"),
  };
}

export async function runBrowserbaseCodex({
  url, goal, logsDir, timeoutMs, signal, plannerRoot,
}) {
  const connectUrl = process.env.BROWSERBASE_CONNECT_URL;
  const endpoint = URL.parse(connectUrl || "");
  if (endpoint?.protocol !== "wss:") {
    throw new Error("Set BROWSERBASE_CONNECT_URL to the existing Browserbase secure WebSocket endpoint.");
  }
  const runtime = await loadBrowserbaseChat({ logsDir, plannerRoot });
  signal?.throwIfAborted();

  let browser;
  try {
    browser = await connectPlaywrightBrowser(connectUrl, { timeout: timeoutMs, noDefaults: true });
  } catch {
    throw new Error("Could not attach to the configured Browserbase endpoint. Check that the session is still running.");
  }
  try {
    process.stderr.write(`Attached to Browserbase. Codex artifacts: ${runtime.artifactsRoot}\n`);
    await runCodexTerminal({ goal, signal, openChat: ({ goal: initialGoal, signal: chatSignal, emit }) =>
      openBrowserbaseChat({ ...runtime, browser, url, goal: initialGoal, signal: chatSignal, emit }) });
  } finally {
    // Over CDP, closing the Playwright connection disconnects its transport.
    await browser.close().catch(() => {});
  }
}
