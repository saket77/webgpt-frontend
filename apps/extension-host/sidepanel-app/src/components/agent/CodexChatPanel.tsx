import { Box, Button, Group, Paper, ScrollArea, Stack, Text, Textarea } from "@mantine/core";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AgentSession } from "../../controllers/useAgentRunController";
import { CodexActivityLog } from "./CodexActivityLog";

type CodexChatPanelProps = {
  session: AgentSession;
  activeTabId: number | null;
  status: string;
  busyAction: string | null;
  canStop: boolean;
  canReset: boolean;
  onSend: (text: string, messageId: string) => Promise<boolean>;
  onStop: () => void;
  onReset: () => void;
};

export function CodexChatPanel({
  session, activeTabId, status, busyAction, canStop, canReset, onSend, onStop, onReset,
}: CodexChatPanelProps) {
  const [draft, setDraft] = useState("");
  const pending = useRef<{ id: string; text: string } | null>(null);
  const inFlight = useRef(false);
  const viewport = useRef<HTMLDivElement | null>(null);
  const follow = useRef(true);
  const messages = session.codexMessages || [];
  const prompt = session.codexStatus === "awaiting_user" ? session.codexPrompt : null;
  const maxLength = prompt ? 2000 : 4000;
  const canReconnect = !session.codexBindingLost || activeTabId === session.attachedTabId;
  const readyForMessage = session.codexStatus === "idle" || session.codexStatus === "paused_read_only";
  const isReady = canReconnect && !session.running && (readyForMessage || Boolean(prompt));
  const canSend = isReady && !busyAction && draft.length <= maxLength && Boolean(draft.trim());
  const terminal = ["completed", "failed", "stopped"].includes(session.codexStatus || "");
  const terminalDetail = terminal ? session.finalResult?.summary : undefined;
  const pauseDetail = !terminal && (session.codexWritePaused || session.codexStatus === "paused_read_only")
    ? session.codexPauseMessage || "Codex can still read the tab while WebGPT checks the last action."
    : undefined;

  useEffect(() => {
    const element = viewport.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, [messages.length, prompt?.id, terminalDetail, pauseDetail]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend || inFlight.current) return;

    const text = draft.trim();
    if (pending.current?.text !== text) {
      pending.current = { id: crypto.randomUUID(), text };
    }
    inFlight.current = true;
    try {
      if (await onSend(text, pending.current.id)) {
        setDraft("");
        pending.current = null;
      }
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <Paper className="chat-surface" withBorder>
      <Stack className="chat-layout" gap={0}>
        <Group className="chat-toolbar" justify="space-between" wrap="nowrap">
          <Text size="sm" fw={700} c="dimmed" role="status">{status}</Text>
          <Button variant="subtle" size="compact-sm" disabled={!canReset}
            loading={busyAction === "reset"} onClick={onReset}>
            New chat
          </Button>
        </Group>

        {session.codexActivity?.length ? (
          <CodexActivityLog activities={session.codexActivity} terminal={terminal} />
        ) : null}

        <ScrollArea
          className="chat-scroll"
          offsetScrollbars
          viewportRef={viewport}
          onScrollPositionChange={() => {
            const element = viewport.current;
            if (element) follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
          }}
        >
          <Stack className="codex-transcript" gap="sm" p="md" role="log" aria-label="Codex chat">
            {messages.map(({ id, role, text }) => (
              <Paper
                key={`${role}:${id}`}
                component="article"
                aria-label={role === "user" ? "You" : "Codex"}
                className={role === "user" ? "user-message" : "confirmation-panel"}
              >
                <Text className="activity-event-body">{text}</Text>
              </Paper>
            ))}
            {prompt && !messages.some((message) => message.id === prompt.id || (
              message.role === "assistant" && message.text === prompt.message
            )) && (
              <Paper className="confirmation-panel"><Text className="activity-event-body">{prompt.message}</Text></Paper>
            )}
            {terminalDetail && terminalDetail !== status && terminalDetail !== `${status}.` && (
              <Text size="sm" c="dimmed">{terminalDetail}</Text>
            )}
            {pauseDetail && pauseDetail !== status && (
              <Text size="sm" c="dimmed">{pauseDetail}</Text>
            )}
            {session.codexTimeline && (
              <details className="codex-timeline">
                <summary>Run timeline</summary>
                <Text size="xs" className="activity-event-body">{session.codexTimeline}</Text>
              </details>
            )}
          </Stack>
        </ScrollArea>

        <Box className="composer-wrap" component="form" onSubmit={(event) => void handleSubmit(event)}>
          <Textarea
            className="composer-input"
            autosize
            minRows={1}
            maxRows={5}
            maxLength={maxLength}
            aria-label={prompt ? "Answer Codex" : "Message Codex"}
            placeholder={prompt ? "Answer Codex..." : "Message Codex..."}
            disabled={!isReady || busyAction === "codexSend"}
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (canSend) event.currentTarget.form?.requestSubmit();
            }}
          />
          <Group justify="space-between" mt={10} wrap="nowrap">
            <Button type="button" color="red" variant="light" radius="xl" disabled={!canStop}
              loading={busyAction === "stop"} onClick={onStop}>
              Stop
            </Button>
            <Button type="submit" radius="xl" disabled={!canSend} loading={busyAction === "codexSend"}>
              Send
            </Button>
          </Group>
        </Box>
      </Stack>
    </Paper>
  );
}
