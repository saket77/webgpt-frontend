import { Box, Button, Group, Paper, ScrollArea, Stack, Text, Textarea } from "@mantine/core";
import { Fragment, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { downloadFile, type AgentSession, type ChatFile, type CodexActivity } from "../../controllers/useAgentRunController";
import { CodexActivityLog } from "./CodexActivityLog";

type CodexChatPanelProps = {
  session?: AgentSession;
  busyAction?: string;
  onSend: (text: string) => Promise<boolean>;
  onStop: () => Promise<unknown>;
  onReset: () => void;
};

function FileCard({ file, sessionId }: { file: ChatFile; sessionId: string }) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const size = file.size < 1024 ? file.size + " B" : file.size < 1024 * 1024
    ? Math.round(file.size / 1024) + " KB" : (file.size / 1024 / 1024).toFixed(1) + " MB";
  async function download() {
    setPending(true);
    setFailed(false);
    try {
      await downloadFile(sessionId, file);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="chat-file">
      <Text className="chat-file-name" size="sm" fw={600}>{file.name}</Text>
      <Text size="xs" c="#595563">{file.name.split(".").at(-1)?.toUpperCase()} · {size}</Text>
      <Button type="button" size="compact-sm" color="violet.9" variant="light" radius="md"
        aria-label={"Download " + file.name} loading={pending} onClick={() => void download()}
        leftSection={<svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="M10 2v10m-4-4 4 4 4-4M3 13v3h14v-3" stroke="currentColor" strokeWidth="1.8"
            strokeLinecap="round" strokeLinejoin="round"/>
        </svg>}>Download</Button>
      {failed && <Text role="alert" c="red" size="xs">Couldn’t download this file. Try again while the chat is connected.</Text>}
    </div>
  );
}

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
            {session?.messages.map(({ id, role, text, files, fileError }) => (
              <Fragment key={id}>
                <Paper component="article" aria-label={role === "user" ? "You" : "Codex"}
                  className={role === "user" ? "user-message" : "confirmation-panel"}>
                  {text && <Text className="activity-event-body">{text}</Text>}
                  {files?.map(file => <FileCard key={file.id} file={file} sessionId={session.sessionId} />)}
                  {fileError && <Text role="alert" c="red" size="xs">Some files could not be received.</Text>}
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
