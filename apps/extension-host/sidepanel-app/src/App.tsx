import { Alert, AppShell, Group, Text } from "@mantine/core";
import { CodexChatPanel } from "./components/agent/CodexChatPanel";
import { useAgentRunController } from "./controllers/useAgentRunController";

export default function App() {
  const { session, activeTabId, busyAction, error, status, canStop, canReset,
    handleSend, handleReset, handleStop } = useAgentRunController();

  return (
    <AppShell padding={0}>
      <AppShell.Header className="app-header">
        <Group h="100%" px="md"><Text fw={600}>Patchwork</Text></Group>
      </AppShell.Header>
      <AppShell.Main className="app-main">
        <div className="run-page">
          {error && <Alert color="red" role="alert">{error}</Alert>}
          <CodexChatPanel
            key={session.runId || "new"}
            session={session}
            activeTabId={activeTabId}
            busyAction={busyAction}
            status={status}
            canStop={canStop}
            canReset={canReset}
            onSend={handleSend}
            onReset={() => void handleReset()}
            onStop={handleStop}
          />
        </div>
      </AppShell.Main>
    </AppShell>
  );
}
