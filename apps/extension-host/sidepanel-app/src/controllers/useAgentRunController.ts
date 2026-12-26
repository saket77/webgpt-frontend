import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatFile, SessionView, State } from "../../../src/protocol";
export type { Activity as CodexActivity, ChatFile, SessionView as AgentSession } from "../../../src/protocol";

export type Command = { type: string; sessionId?: string; id?: string; text?: string; code?: string };

async function send(command: Command) {
  const response = await chrome.runtime.sendMessage(command);
  if (response.error) throw new Error(response.error);
  return response.value;
}

export async function downloadFile(sessionId: string, file: ChatFile) {
  const base64 = await send({ type: "download", sessionId, id: file.id });
  const binary = atob(base64);
  if (binary.length !== file.size) throw new Error("Incomplete download.");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const link = document.createElement("a");
  link.download = file.name;
  link.href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  try {
    link.click();
  } finally {
    // Chrome starts consuming the blob asynchronously after the click.
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  }
}

export function useAgentRunController() {
  const [state, setState] = useState<State>();
  const [selected, select] = useState<string | null>();
  const [busyAction, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const pendingChat = useRef<Set<string> | null>(null);

  const update = useCallback(async () => {
    try {
      const next: State = await send({ type: "state" });
      setState(next);
      const newChat = next.sessions.find(s => s.internal && pendingChat.current && !pendingChat.current.has(s.sessionId));
      if (newChat) {
        select(newChat.sessionId);
        pendingChat.current = null;
      } else if (next.error) {
        pendingChat.current = null;
      }
    } catch (reason) {
      setError(String(reason));
    }
  }, []);

  useEffect(() => {
    function receive(message: { type: string }) {
      if (message.type === "changed") void update();
    }
    chrome.runtime.onMessage.addListener(receive);
    const initial = window.setTimeout(() => void update(), 0);
    return () => {
      window.clearTimeout(initial);
      chrome.runtime.onMessage.removeListener(receive);
    };
  }, [update]);

  const session: SessionView | undefined = selected === undefined
    ? state?.sessions.findLast(s => s.internal)
    : state?.sessions.find(s => s.internal && s.sessionId === selected);

  async function run(command: Command): Promise<boolean> {
    setBusy(command.type);
    setError(undefined);
    try {
      await send(command);
      return true;
    } catch (reason) {
      setError(String(reason));
      return false;
    } finally {
      setBusy(undefined);
    }
  }

  async function handleSend(text: string) {
    if (!session) pendingChat.current = new Set(state?.sessions.map(s => s.sessionId));
    const ok = await run({
      type: session?.question ? "answer" : "chat", sessionId: session?.sessionId,
      id: session?.question?.id, text,
    });
    if (!ok) pendingChat.current = null;
    return ok;
  }

  return { state, session, busyAction, error: error ?? state?.error, run, select, handleSend };
}
