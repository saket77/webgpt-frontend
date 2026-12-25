import { useCallback, useEffect, useRef, useState } from "react";

type CodexMessage = { id: string; role: "user" | "assistant"; text: string };

export type CodexActivity = {
  id: string;
  kind?: "turn_interrupted";
  source: "codex" | "chrome" | "pomerado" | "verification";
  phase: "started" | "completed" | "failed" | "notice" | "interrupted";
  label: string;
  detail?: string;
  at?: string;
  updatedAt?: string;
  afterMessage?: Pick<CodexMessage, "id" | "role">;
};

export type AgentSession = {
  tabId?: number;
  attachedTabId?: number;
  runId?: string;
  codexStatus?: string;
  codexCanInterrupt?: boolean;
  codexWritePaused?: boolean;
  codexPauseMessage?: string | null;
  codexMessages?: CodexMessage[];
  codexActivity?: CodexActivity[];
  codexPrompt?: { id: string; message: string } | null;
  codexBindingLost?: boolean;
  finalResult?: { summary?: string; errorCode?: string } | null;
  running?: boolean;
};

type Action = "codexSend" | "stop" | "reset";

async function sendToWorker(message: Record<string, unknown>) {
  const reply = await chrome.runtime.sendMessage(message) as { ok?: boolean; session?: AgentSession; error?: string };
  if (!reply?.ok) throw new Error(reply?.error || "The Patchwork service worker did not respond.");
  return reply;
}

export function useAgentRunController() {
  const [session, setSession] = useState<AgentSession>({});
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [busyAction, setBusyAction] = useState<Action | null>(null);
  const [error, setError] = useState("");
  const tabId = useRef<number | null>(null);
  const bound = useRef(false);
  const actionInFlight = useRef(false);
  const requestVersion = useRef(0);

  const readSession = useCallback(async (selected: number) => {
    const version = ++requestVersion.current;
    const { session: next } = await sendToWorker({ type: "WEBGPT_GET_SESSION", tabId: selected });
    if (version !== requestVersion.current || tabId.current !== selected) return;
    bound.current = Boolean(next?.runId);
    setSession(next ?? {});
  }, []);

  const refreshActive = useCallback(async () => {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    const selected = active?.id ?? null;
    setActiveTabId(selected);
    if (!bound.current && !actionInFlight.current && selected !== null) {
      tabId.current = selected;
      await readSession(selected);
    }
  }, [readSession]);

  const showError = useCallback((problem: unknown) => {
    setError(problem instanceof Error ? problem.message : String(problem));
  }, []);

  useEffect(() => {
    function refresh() { void refreshActive().catch(showError); }
    function handleEvent(message: { type?: string; tabId?: number }) {
      if (message.type === "WEBGPT_AGENT_EVENT" && typeof message.tabId === "number" && tabId.current === message.tabId) {
        void readSession(message.tabId).catch(showError);
      }
    }
    refresh();
    chrome.tabs.onActivated.addListener(refresh);
    chrome.windows.onFocusChanged.addListener(refresh);
    chrome.runtime.onMessage.addListener(handleEvent);
    return () => {
      requestVersion.current += 1;
      chrome.tabs.onActivated.removeListener(refresh);
      chrome.windows.onFocusChanged.removeListener(refresh);
      chrome.runtime.onMessage.removeListener(handleEvent);
    };
  }, [readSession, refreshActive, showError]);

  async function perform(action: Action, message: Record<string, unknown>) {
    const selected = tabId.current;
    if (selected === null || actionInFlight.current) return false;
    actionInFlight.current = true;
    setBusyAction(action);
    setError("");
    try {
      await sendToWorker({ ...message, tabId: selected, runId: session.runId });
      await readSession(selected);
      return true;
    } catch (problem) {
      showError(problem);
      return false;
    } finally {
      actionInFlight.current = false;
      setBusyAction(null);
    }
  }

  async function handleSend(text: string, messageId: string) {
    if (!session.runId) {
      if (tabId.current !== activeTabId) return false;
      return perform("codexSend", { type: "WEBGPT_START_AGENT", goal: text });
    }
    if (session.codexPrompt && session.codexStatus === "awaiting_user") {
      return perform("codexSend", { type: "WEBGPT_CODEX_ANSWER", promptId: session.codexPrompt.id, text });
    }
    return perform("codexSend", { type: "WEBGPT_CODEX_SEND_MESSAGE", messageId, text });
  }

  async function handleReset() {
    if (await perform("reset", { type: "WEBGPT_RESET_SESSION" })) {
      await refreshActive().catch(showError);
    }
  }

  return {
    session, activeTabId, busyAction, error,
    status: session.codexStatus === "connecting" ? "Connecting to Chrome…" : "Codex is working…",
    canStop: Boolean(session.codexCanInterrupt && !busyAction),
    canReset: Boolean(session.runId && !busyAction && session.codexStatus !== "stopping"),
    handleSend, handleReset,
    handleStop: () => perform("stop", { type: "WEBGPT_STOP_AGENT" }),
  };
}
