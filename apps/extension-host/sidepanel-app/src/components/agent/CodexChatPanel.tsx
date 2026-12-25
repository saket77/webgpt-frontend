import { Box, Button, Group, Paper, ScrollArea, Stack, Text, Textarea } from "@mantine/core";
import { Fragment, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { AgentSession, CodexActivity } from "../../controllers/useAgentRunController";
import { CodexActivityLog } from "./CodexActivityLog";

type CodexChatPanelProps = {
  session: AgentSession;
  activeTabId: number | null;
  status: string;
  busyAction: string | null;
  canStop: boolean;
  canReset: boolean;
  onSend: (text: string, messageId: string) => Promise<boolean>;
  onStop: () => Promise<unknown>;
  onReset: () => void;
};

type ChatMessage = NonNullable<AgentSession["codexMessages"]>[number];
const emptyMessages: ChatMessage[] = [];
const emptyActivities: CodexActivity[] = [];

function messageKey({ role, id }: Pick<ChatMessage, "role" | "id">) {
  return `${role}:${id}`;
}

function groupActivity(messages: ChatMessage[], activities: CodexActivity[]) {
  const byMessage = new Map(messages.map((message) => [messageKey(message), [] as CodexActivity[]]));
  const legacy: CodexActivity[] = [];
  const orphaned: CodexActivity[] = [];
  for (const activity of activities) {
    if (!activity.afterMessage) {
      legacy.push(activity);
      continue;
    }
    const group = byMessage.get(messageKey(activity.afterMessage)) ?? orphaned;
    group.push(activity);
  }
  return { byMessage, legacy, orphaned };
}

export function CodexChatPanel({
  session, activeTabId, status, busyAction, canStop, canReset, onSend, onStop, onReset,
}: CodexChatPanelProps) {
  const [draft, setDraft] = useState("");
  const [stopPending, setStopPending] = useState(false);
  const pending = useRef<{ id: string; text: string } | null>(null);
  const inFlight = useRef(false);
  const viewport = useRef<HTMLDivElement | null>(null);
  const follow = useRef(true);
  const messages = session.codexMessages ?? emptyMessages;
  const activities = session.codexActivity ?? emptyActivities;
  const { byMessage, legacy, orphaned } = groupActivity(messages, activities);
  const lastMessage = messages.at(-1);
  const legacyBefore = lastMessage?.role === "assistant" ? lastMessage.id : null;
  const stopping = stopPending || busyAction === "stop" || session.codexStatus === "stopping";
  const prompt = session.codexStatus === "awaiting_user" ? session.codexPrompt : null;
  const maxLength = prompt ? 2000 : 4000;
  const canReconnect = !session.codexBindingLost || activeTabId === session.attachedTabId;
  const readyForMessage = !session.runId ? activeTabId !== null :
    session.codexStatus === "idle" || session.codexStatus === "paused_read_only";
  const isReady = canReconnect && !stopping && !session.running && (readyForMessage || Boolean(prompt));
  const canSend = isReady && !busyAction && draft.length <= maxLength && Boolean(draft.trim());
  const terminal = ["completed", "failed", "stopped"].includes(session.codexStatus || "");
  const terminalDetail = terminal ? session.finalResult?.summary || status : undefined;
  const terminalErrorCode = session.codexStatus === "failed" ? session.finalResult?.errorCode : undefined;
  const pauseDetail = !terminal && (session.codexWritePaused || session.codexStatus === "paused_read_only")
    ? session.codexPauseMessage || "Codex can still read the tab while Patchwork checks the last action."
    : undefined;
  const bindingDetail = !terminal && session.codexBindingLost
    ? "Tab disconnected. Send a follow-up from the original tab to reconnect."
    : undefined;
  let progress = "";
  if (stopping) progress = "Stopping…";
  else if (session.codexStatus === "connecting") progress = status;
  else if (session.running && !pauseDetail && (!lastMessage || !byMessage.get(messageKey(lastMessage))?.length)) {
    progress = status;
  }

  useLayoutEffect(() => {
    const element = viewport.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, [messages, activities, prompt?.id, terminalDetail, terminalErrorCode, pauseDetail, bindingDetail, progress]);

  async function handleStop() {
    if (!canStop || stopping) return;
    setStopPending(true);
    try {
      await onStop();
    } finally {
      setStopPending(false);
    }
  }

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
        <Group className="codex-chat-toolbar" justify="flex-end" wrap="nowrap">
          <Button variant="subtle" size="compact-sm" disabled={!canReset}
            loading={busyAction === "reset"} onClick={onReset}>
            New chat
          </Button>
        </Group>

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
            <CodexActivityLog activities={orphaned} terminal={terminal} earlier />
            {messages.map(({ id, role, text }) => (
              <Fragment key={messageKey({ id, role })}>
                {role === "assistant" && id === legacyBefore && (
                  <CodexActivityLog activities={legacy} terminal={terminal} earlier />
                )}
                <Paper component="article" aria-label={role === "user" ? "You" : "Codex"}
                  className={role === "user" ? "user-message" : "confirmation-panel"}>
                  <Text className="activity-event-body">{text}</Text>
                </Paper>
                <CodexActivityLog activities={byMessage.get(messageKey({ id, role })) ?? emptyActivities} terminal={terminal} />
              </Fragment>
            ))}
            {legacyBefore === null && <CodexActivityLog activities={legacy} terminal={terminal} earlier />}
            {prompt && !messages.some((message) => message.id === prompt.id || (
              message.role === "assistant" && message.text === prompt.message
            )) && (
              <Paper className="confirmation-panel"><Text className="activity-event-body">{prompt.message}</Text></Paper>
            )}
            {terminalDetail && terminalDetail !== lastMessage?.text && (
              <Text className="codex-transcript-status">{terminalDetail}</Text>
            )}
            {terminalErrorCode && (
              <Text component="code" className="codex-transcript-status" aria-label="Codex error code">{terminalErrorCode}</Text>
            )}
            {pauseDetail && <Text className="codex-transcript-status">{pauseDetail}</Text>}
            {bindingDetail && <Text className="codex-transcript-status">{bindingDetail}</Text>}
            {progress && <Text className="codex-transcript-status">{progress}</Text>}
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
          <Group mt={10} wrap="nowrap">
            {(canStop || stopping) && (
              <Button type="button" color="red" variant="light" radius="xl" disabled={stopping}
                loading={stopping} onClick={() => void handleStop()}>
                Stop
              </Button>
            )}
            <Button type="submit" radius="xl" ml="auto" disabled={!canSend} loading={busyAction === "codexSend"}>
              Send
            </Button>
          </Group>
        </Box>
      </Stack>
    </Paper>
  );
}
