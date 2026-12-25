import { Box, Button, Group, Paper, ScrollArea, Stack, Text, Textarea } from "@mantine/core";
import { Fragment, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { AgentSession, CodexActivity } from "../../controllers/useAgentRunController";
import { CodexActivityLog } from "./CodexActivityLog";

type CodexChatPanelProps = {
  session?: AgentSession;
  busyAction?: string;
  onSend: (text: string) => Promise<boolean>;
  onStop: () => Promise<unknown>;
  onReset: () => void;
};

export function CodexChatPanel({ session, busyAction, onSend, onStop, onReset }: CodexChatPanelProps) {
  const [draft, setDraft] = useState("");
  const viewport = useRef<HTMLDivElement | null>(null);
  const follow = useRef(true);
  const byMessage = new Map<string | undefined, CodexActivity[]>();
  for (const entry of session?.activities ?? []) {
    const list = byMessage.get(entry.afterMessage) ?? [];
    list.push(entry);
    byMessage.set(entry.afterMessage, list);
  }
  const prompt = session?.question;
  const running = session?.status === "running" || session?.status === "awaiting_user";
  const connecting = session?.status === "connecting";
  const isReady = !busyAction && !connecting && (!running || !!prompt);
  const canSend = isReady && !!draft.trim();

  useLayoutEffect(() => {
    const element = viewport.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, [session]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (canSend && await onSend(draft.trim())) setDraft("");
  }

  return (
    <Paper className="chat-surface" withBorder>
      <Stack className="chat-layout" gap={0}>
        <Group className="codex-chat-toolbar" justify="space-between" wrap="nowrap">
          <Text size="xs" c="dimmed">{session && <><span className="group-dot" style={{ backgroundColor: session.color }}/> {session.tabIds.length} shared {session.tabIds.length === 1 ? "tab" : "tabs"}</>}</Text>
          <Button variant="subtle" size="compact-sm" disabled={!session} onClick={onReset}>New chat</Button>
        </Group>
        <ScrollArea className="chat-scroll" offsetScrollbars viewportRef={viewport} onScrollPositionChange={() => {
          const element = viewport.current;
          if (element) follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}>
          <Stack className="codex-transcript" gap="sm" p="md" role="log" aria-label="Codex chat">
            {!session && <Text size="sm" c="dimmed">Send a message, then choose the Chrome tabs to share with WebGPT.</Text>}
            <CodexActivityLog activities={byMessage.get(undefined) ?? []} terminal={!running} />
            {session?.messages.map(({ id, role, text }) => (
              <Fragment key={id}>
                <Paper component="article" aria-label={role === "user" ? "You" : "Codex"}
                  className={role === "user" ? "user-message" : "confirmation-panel"}>
                  <Text className="activity-event-body">{text}</Text>
                </Paper>
                <CodexActivityLog activities={byMessage.get(id) ?? []} terminal={!running} />
              </Fragment>
            ))}
            {prompt && <Paper className="confirmation-panel"><Text className="activity-event-body">{prompt.text}</Text></Paper>}
            {connecting && <Text className="codex-transcript-status">Choose tabs in the WebGPT picker.</Text>}
            {session?.status === "running" && <Text className="codex-transcript-status">Working…</Text>}
            {session?.status === "stopped" && <Text className="codex-transcript-status">Stopped. Send another message to continue.</Text>}
          </Stack>
        </ScrollArea>
        <Box className="composer-wrap" component="form" onSubmit={handleSubmit}>
          <Textarea className="composer-input" autosize minRows={1} maxRows={5} maxLength={prompt ? 2000 : 4000}
            aria-label={prompt ? "Answer Codex" : "Message Codex"}
            placeholder={prompt ? "Answer Codex…" : "Message Codex…"}
            disabled={!isReady} value={draft} onChange={event => setDraft(event.currentTarget.value)}
            onKeyDown={event => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (canSend) event.currentTarget.form?.requestSubmit();
            }}/>
          <Group mt={10} wrap="nowrap">
            {running && <Button type="button" color="red" variant="light" radius="xl"
              loading={busyAction === "stop"} onClick={() => void onStop()}>Stop</Button>}
            <Button type="submit" radius="xl" ml="auto" disabled={!canSend} loading={busyAction === "chat" || busyAction === "answer"}>Send</Button>
          </Group>
        </Box>
      </Stack>
    </Paper>
  );
}
