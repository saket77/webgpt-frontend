import { randomUUID } from "node:crypto";
import { connectPlaywrightBrowser, createBrowserbaseSession } from "./browserbaseClient.js";
import { createCloudEventSink } from "./eventSink.js";
import { loadBrowserbaseChat, openBrowserbaseChat } from "./runCodex.js";

export async function runCloudWebGpt({
  url, goal, projectId, logsDir, plannerRoot, timeoutMs = 120_000, logStream = process.stdout,
  onEvent, onEventLogReady, onSessionReady, signal, connectUrl = process.env.BROWSERBASE_CONNECT_URL,
} = {}) {
  // Preflight the common runner and exact browser verifier before creating a provider session.
  const runtime = await loadBrowserbaseChat({ logsDir, plannerRoot });
  const destination = URL.parse(url);
  if (destination?.protocol !== "https:" || destination.username || destination.password ||
      typeof goal !== "string" || !goal.trim() || goal.length > 4_000) {
    throw new Error("Supply a selected HTTPS page and a text goal.");
  }
  if (connectUrl && URL.parse(connectUrl)?.protocol !== "wss:") {
    throw new Error("Browserbase connections require a secure WebSocket endpoint.");
  }
  const controller = new AbortController();
  const runSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  runSignal.throwIfAborted();
  const browserbase = connectUrl ? { connectUrl } : await createBrowserbaseSession({ projectId });
  const references = { browserbaseSessionId: browserbase.sessionId || "", sessionUrl: browserbase.sessionUrl || "",
    liveViewUrl: browserbase.liveViewUrl || "" };
  await onSessionReady?.(references);
  const { eventSink, eventLogPath } = await createCloudEventSink({ logsDir, runLabel: "browserbase", stream: logStream, onEvent });
  await onEventLogReady?.({ eventLogPath });
  let browser;
  let bound;
  let eventWrites = Promise.resolve();
  let summary = "";
  let question;
  let status = "failed";
  try {
    try {
      browser = await connectPlaywrightBrowser(browserbase.connectUrl, { timeout: timeoutMs, noDefaults: true });
    } catch {
      throw new Error("Could not attach to the Browserbase browser.");
    }
    let selected = destination.href;
    if (!connectUrl) {
      const context = browser.contexts()[0];
      const page = context?.pages()[0];
      if (!page) throw new Error("Browserbase did not provide a browser page.");
      await page.goto(selected, { waitUntil: "domcontentloaded", timeout: timeoutMs });
      selected = page.url();
    }
    const messageId = randomUUID();
    bound = await openBrowserbaseChat({ ...runtime, browser, url: selected, goal, signal: runSignal, emit(frame) {
      eventWrites = eventWrites.then(() => eventSink.addEvent(0, {
        kind: frame.type, ...(frame.activity && { activity: frame.activity }), ...(frame.type === "run" && { status: frame.status }),
      })).catch(() => {});
      if (frame.type === "chat" && frame.message.role === "assistant") summary = frame.message.text;
      if (frame.type === "prompt") {
        question = frame.prompt.message;
        bound?.conversation.interrupt(messageId);
      }
    } });
    const result = await bound.conversation.turn(goal, messageId);
    status = question ? "awaiting_user" : result?.interrupted ? "stopped" : "completed";
    await eventWrites;
    return { ...references, ok: status === "completed", status, summary, eventLogPath,
      plannerRunId: bound.runId, finalResult: question ? { question } : null };
  } finally {
    controller.abort(new Error("The Browserbase run is closed."));
    try {
      if (bound) {
        try { await bound.conversation.close(); bound.conversation.trace.finish(status); }
        finally { await bound.close(); }
      }
    } finally {
      await browser?.close().catch(() => {});
    }
  }
}
