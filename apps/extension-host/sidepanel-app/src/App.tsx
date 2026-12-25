import { Alert, AppShell, Button, Group, Modal, Paper, Stack, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import { CodexChatPanel } from "./components/agent/CodexChatPanel";
import { useAgentRunController } from "./controllers/useAgentRunController";

const statusNames = {
  connecting: "Waiting for approval", idle: "Connected", running: "Running",
  awaiting_user: "Waiting for your answer", stopped: "Stopped",
};

function RunId({ id, client }: { id: string; client: string }) {
  const [feedback, setFeedback] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(id);
      setFeedback("Copied");
    } catch {
      setFeedback("Select the ID to copy it manually.");
    }
  }
  return (
    <div className="run-id">
      <Group justify="space-between" wrap="nowrap">
        <Text size="xs" fw={600}>Run ID</Text>
        <Button size="compact-xs" variant="subtle" aria-label={"Copy run ID for " + client}
          onClick={() => void copy()}>Copy</Button>
      </Group>
      <code aria-label={"Run ID for " + client}>{id}</code>
      <Text role="status" size="xs">{feedback}</Text>
    </div>
  );
}

export default function App() {
  const { state, session, busyAction, error, run, select, handleSend } = useAgentRunController();
  const [manager, setManager] = useState(false);
  const [code, setCode] = useState("");
  const ready = state?.connection === "ready";

  return (
    <AppShell padding={0}>
      <AppShell.Header className="app-header">
        <Group h="100%" justify="space-between" wrap="nowrap">
          <Text fw={650}>WebGPT <Text span size="xs">{state?.slot.toUpperCase()}</Text></Text>
          {state && <Button size="compact-sm" color="white" variant="subtle" onClick={() => setManager(true)}>
            Sessions ({state.sessions.length})
          </Button>}
        </Group>
      </AppShell.Header>
      <AppShell.Main className="app-main">
        <div className="run-page">
          {error && <Alert color="red" role="alert">{error}</Alert>}
          {ready ? (
            <CodexChatPanel
              key={session?.sessionId ?? "new"}
              session={session}
              busyAction={busyAction}
              onSend={handleSend}
              onReset={() => select(null)}
              onStop={() => run({ type: "stop", sessionId: session?.sessionId })}
            />
          ) : (
            <Paper p="lg" radius="xl" className="pairing-card">
              {state?.slot === "hosted" && (
                <Stack gap="xs" mb="lg">
                  <Text size="lg" fw={650}>Use WebGPT locally</Text>
                  <Text size="sm">On your Mac, add this command to Claude or Codex as a local MCP server.</Text>
                  <code className="setup-command">npx -y @webgpt/mcp@latest --extension</code>
                  <Text size="sm">Ask the client to connect, then choose the tabs to share. Local sessions work without pairing. Manage access in Sessions.</Text>
                </Stack>
              )}
              {state?.connection === "pair" ? (
                <form onSubmit={event => {
                  event.preventDefault();
                  void run({ type: "pair", code });
                  setCode("");
                }}>
                  <Stack>
                    <Text size="lg" fw={650}>{state.slot === "hosted" ? "Pair the hosted pilot" : "Pair this Chrome profile"}</Text>
                    <Text size="sm" style={{ overflowWrap: "anywhere" }}>
                      {state.slot === "hosted"
                        ? <>Enter the 8-digit pairing code for <strong>{state.hostedHost}</strong>. This service will receive your chats and data from the tabs you share.</>
                        : <>Enter the 8-digit code shown by the local WebGPT installer or status command for {state.slot.toUpperCase()}.</>}
                    </Text>
                    <TextInput label="Pairing code" value={code} autoComplete="off" inputMode="numeric"
                      pattern="[0-9]{8}" maxLength={8} onChange={event => setCode(event.currentTarget.value.replace(/\D/g, ""))}/>
                    <Button radius="xl" type="submit" disabled={code.length !== 8}>Pair profile</Button>
                  </Stack>
                </form>
              ) : state?.connection === "offline" ? (
                <Button onClick={() => void run({ type: "retry" })}>Reconnect</Button>
              ) : <Text>Connecting to WebGPT…</Text>}
            </Paper>
          )}
        </div>
      </AppShell.Main>
      <Modal opened={manager} onClose={() => setManager(false)} title="Browser sessions" radius="lg">
        <Stack>
          {!state?.sessions.length && <Text size="sm">No shared tabs yet. Ask your local client to connect or start a paired chat.</Text>}
          {state?.sessions.map(item => (
            <Paper key={item.sessionId} withBorder p="sm" radius="md">
              <Text className="session-name" fw={600}><span className="group-dot" style={{ backgroundColor: item.color }} />{item.client}</Text>
              <Text size="sm" c="dimmed">{item.route === "hosted" ? "Hosted" : item.route === "local" ? "Local" : item.route.toUpperCase()} · {statusNames[item.status]} · {item.tabIds.length} {item.tabIds.length === 1 ? "tab" : "tabs"} · {item.internal ? "Side panel" : "External client"}</Text>
              {item.internal && <Text size="sm" lineClamp={1}>{item.messages[0]?.text}</Text>}
              {!item.internal && <Text size="sm" lineClamp={1}>{item.activities.at(-1)?.label}</Text>}
              <RunId id={item.runId} client={item.client} />
              <Group gap="xs" mt="sm">
                {item.status === "running" && <Button size="compact-sm" variant="light" color="orange" onClick={() => void run({ type: "stop", sessionId: item.sessionId })}>Stop</Button>}
                {item.internal && <Button size="compact-sm" variant="light" onClick={() => {
                  select(item.sessionId);
                  setManager(false);
                }}>Open chat</Button>}
                <Button size="compact-sm" variant="light" color="red" onClick={() => void run({ type: "disconnect", sessionId: item.sessionId })}>
                  Disconnect
                </Button>
              </Group>
            </Paper>
          ))}
          <Text size="xs" c="dimmed">Drag tabs into a shared group to add them or out to remove them. Disconnect leaves your tabs open.</Text>
        </Stack>
      </Modal>
    </AppShell>
  );
}
