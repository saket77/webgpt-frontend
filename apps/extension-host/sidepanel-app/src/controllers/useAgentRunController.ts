/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable react-hooks/set-state-in-effect */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { canStartCodexBrowserChat } from "../../../src/background/browserChatEligibility.js";
import {
  type RunLaunchRequest,
  useAgentLaunchRequest,
} from "../hooks/useAgentLaunchRequest";
import {
  adapterMintStatusText,
  isCodexBrowserConfigured,
  type AdapterMintOutcome,
  type AdapterMintPhase,
  type AttachmentPayload,
} from "../hooks/useAgentActions";
import { useAgentUX } from "../providers";

declare const chrome: any;

export type AgentEvent = {
  kind: string;
  timestamp?: number;
  message?: string;
  step?: number;
  url?: string;
  title?: string;
  controlsCount?: number;
  frameCount?: number;
  primaryFrameId?: number | null;
  frameId?: number | null;
  plannerStatus?: string;
  activePlanner?: string;
  mintPhase?: AdapterMintPhase;
  reasoning?: string;
  action?: unknown;
  ok?: boolean;
  error?: string;
  reason?: string;
  hint?: string;
  pendingStep?: number;
  nextStep?: number;
  fromTabId?: number;
  toTabId?: number;
  item?: any;
  queue?: any;
  results?: any[];
  surface?: Surface;
  outcome?: AdapterMintOutcome;
};

type CodexMessage = { id: string; role: "user" | "assistant"; text: string };

export type CodexActivity = {
  id: string;
  kind?: "turn_interrupted";
  source: "codex" | "chrome" | "projection" | "pomerado" | "verification";
  phase: "started" | "completed" | "failed" | "notice" | "interrupted";
  label: string;
  detail?: string;
  at?: string;
  updatedAt?: string;
  afterMessage?: Pick<CodexMessage, "id" | "role">;
};

export type AgentSession = {
  runId?: string;
  runKind?: "codex";
  codexStatus?: string;
  codexCanInterrupt?: boolean;
  codexWritePaused?: boolean;
  codexPauseMessage?: string | null;
  codexMessages?: CodexMessage[];
  codexActivity?: CodexActivity[];
  codexPrompt?: { id: string; message: string } | null;
  codexBindingLost?: boolean;
  finalResult?: { summary?: string; errorCode?: string; structuredData?: unknown } | null;
  goal?: string;
  running?: boolean;
  stopRequested?: boolean;
  step?: number;
  pendingStep?: number | null;
  awaitingNavigation?: boolean;
  pausedReason?: string | null;
  events?: AgentEvent[];
  attachedTabId?: number;
  movedToTabId?: number | null;
  movedFromTabId?: number | null;
  lastKnownUrl?: string;
  surface?: Surface;
  isTemplateRun?: boolean;
  templateRunId?: string;
  templateQueue?: unknown;
  artifactFileName?: string;
  pendingAccessSurface?: Surface | "";
  pendingAccessCommand?: unknown;
  adapterMintOutcome?: AdapterMintOutcome;
  activePlanner?: string;
  mintPhase?: AdapterMintPhase;
};

type SessionScope = "home" | "template";

type CodexRunTarget = {
  tabId: number;
  runId: string;
};

type UseAgentRunControllerArgs = {
  launchRequest?: RunLaunchRequest | null;
  onLaunchRequestHandled?: () => void;
  sessionScope?: SessionScope;
};

const DISCLOSURE_STORAGE_KEY = "webgpt_pre_run_disclosure_accepted_v1";
const WEBGPT_HOST_ORIGINS = ["http://*/*", "https://*/*"];
const BROWSER_DOM_SURFACE = "browser_dom";
const GOOGLE_SHEETS_SURFACE = "google_sheets";
const MICROSOFT_EXCEL_SURFACE = "microsoft_excel";

type Surface =
  | typeof BROWSER_DOM_SURFACE
  | typeof GOOGLE_SHEETS_SURFACE
  | typeof MICROSOFT_EXCEL_SURFACE;

type StartOverrides = {
  goal?: string;
  artifactFileName?: string | null;
  inputValues?: Record<string, string[]>;
  isTemplate?: boolean;
  surface?: Surface;
  attachments?: AttachmentPayload[];
  plannerClient?: "classic" | "codex";
  options?: {
    clearEvents?: boolean;
    pendingStatus?: string;
    successStatus?: string;
  };
};

type TemplateQueueStartRequest = {
  goalTemplate: string;
  inputSchema?: Array<{
    key: string;
    label?: string;
    required?: boolean;
  }>;
  inputValues?: Record<string, string[]>;
  artifactFileName?: string | null;
  surface?: Surface;
  options?: {
    clearEvents?: boolean;
    pendingStatus?: string;
    successStatus?: string;
  };
};

type PendingAccessResume = {
  tabId: number;
};

async function getActiveTabId() {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });

  if (!tab?.id) {
    throw new Error("No active tab.");
  }

  return tab.id as number;
}

async function hasAcceptedPreRunDisclosure() {
  const stored = await chrome.storage.local.get(DISCLOSURE_STORAGE_KEY);
  return stored?.[DISCLOSURE_STORAGE_KEY] === true;
}

async function setAcceptedPreRunDisclosure() {
  await chrome.storage.local.set({
    [DISCLOSURE_STORAGE_KEY]: true,
  });
}

async function hasWebGptHostAccess() {
  return chrome.permissions.contains({
    origins: WEBGPT_HOST_ORIGINS,
  });
}

async function requestWebGptHostAccess() {
  return chrome.permissions.request({
    origins: WEBGPT_HOST_ORIGINS,
  });
}

function normalizeSurface(value: unknown): Surface {
  if (value === GOOGLE_SHEETS_SURFACE) return GOOGLE_SHEETS_SURFACE;
  if (value === MICROSOFT_EXCEL_SURFACE) return MICROSOFT_EXCEL_SURFACE;
  return BROWSER_DOM_SURFACE;
}

async function getTabSurface(tabId: number): Promise<Surface> {
  const response = await chrome.runtime.sendMessage({
    type: "WEBGPT_GET_TAB_SURFACE",
    tabId,
  });

  if (!response?.ok) {
    throw new Error(response?.error || "Unable to detect tab surface.");
  }

  return normalizeSurface(response.surface);
}

async function getGoogleSheetsAuthStatus() {
  const response = await chrome.runtime.sendMessage({
    type: "WEBGPT_GET_GOOGLE_SHEETS_AUTH_STATUS",
  });

  if (!response?.ok) {
    throw new Error(response?.error || "Unable to check Google Sheets auth.");
  }

  return response as {
    ok?: boolean;
    authenticated?: boolean;
    authStatus?: string;
    configMissing?: boolean;
    error?: string;
  };
}

async function connectGoogleSheets() {
  const response = await chrome.runtime.sendMessage({
    type: "WEBGPT_CONNECT_GOOGLE_SHEETS",
  });

  if (!response?.ok || !response?.authenticated) {
    throw new Error(response?.error || "Google Sheets authorization failed.");
  }

  return response;
}

async function getMicrosoftExcelAuthStatus() {
  const response = await chrome.runtime.sendMessage({
    type: "WEBGPT_GET_MICROSOFT_EXCEL_AUTH_STATUS",
  });

  if (!response?.ok) {
    throw new Error(response?.error || "Unable to check Microsoft Excel auth.");
  }

  return response as {
    ok?: boolean;
    authenticated?: boolean;
    authStatus?: string;
    configMissing?: boolean;
    error?: string;
  };
}

async function connectMicrosoftExcel() {
  const response = await chrome.runtime.sendMessage({
    type: "WEBGPT_CONNECT_MICROSOFT_EXCEL",
  });

  if (!response?.ok || !response?.authenticated) {
    throw new Error(response?.error || "Microsoft Excel authorization failed.");
  }

  return response;
}

async function resumeAfterAccess(tabId: number) {
  const response = await chrome.runtime.sendMessage({
    type: "WEBGPT_RESUME_AFTER_ACCESS",
    tabId,
  });

  if (!response?.ok) {
    throw new Error(response?.error || "Could not resume after access.");
  }

  return response;
}

function sessionStatusText(session?: AgentSession | null) {
  if (!session) return "Idle";

  if (session.runKind === "codex") {
    switch (session.codexStatus) {
      case "connecting": return "Connecting Codex...";
      case "idle": return session.codexBindingLost
        ? "Tab disconnected. Send a follow-up from the original tab to reconnect."
        : session.codexWritePaused ? "Browser writes paused" : "";
      case "paused_read_only": return "Browser writes paused";
      case "running": return session.codexWritePaused ? "Checking the tab in read-only mode" : "Codex is working";
      case "awaiting_user": return "Waiting for your reply";
      case "stopping": return "Stopping…";
      case "completed": return "Codex finished";
      case "failed": return "Codex run failed";
      case "stopped": return "Codex stopped";
      default: return session.running ? "Codex is working" : "Codex run ended";
    }
  }

  if (session.movedToTabId) {
    return `Session moved to tab ${session.movedToTabId}`;
  }

  if (session.awaitingNavigation) {
    return `Waiting for navigation after step ${
      session.pendingStep || session.step || 0
    }`;
  }

  if (session.running) {
    return session.activePlanner === "pomerado"
      ? adapterMintStatusText(session.mintPhase)
      : `Running step ${session.step || 0}`;
  }

  if (session.pausedReason) {
    if (session.pausedReason === "awaiting_access") {
      return "Paused: waiting for access";
    }

    return `Paused: ${session.pausedReason}`;
  }

  if (session.adapterMintOutcome) {
    switch (session.adapterMintOutcome.status) {
      case "draft_saved": return "Draft saved · Runtime verification pending";
      case "waiting_for_adapter": return "Adapter drafted · Waiting for activation";
      case "not_applicable": return "Adapter mint not applicable";
      case "blocked": return "Adapter mint blocked";
      case "interrupted": return "Adapter mint interrupted";
    }
  }

  if (session.goal) {
    return `Idle. Goal loaded: ${session.goal}`;
  }

  return "Idle";
}

function sessionHasWork(session?: AgentSession | null) {
  return Boolean(
    session?.runId ||
      session?.goal ||
      session?.events?.length ||
      session?.templateRunId ||
      session?.templateQueue,
  );
}

function isTemplateSession(session?: AgentSession | null) {
  return Boolean(
    session?.isTemplateRun || session?.templateRunId || session?.templateQueue,
  );
}

function sessionMatchesScope(
  session: AgentSession | null,
  scope?: SessionScope,
) {
  if (!scope || !sessionHasWork(session)) return true;

  return scope === "template"
    ? isTemplateSession(session)
    : !isTemplateSession(session);
}

function foreignSessionStatusText(scope?: SessionScope) {
  if (scope === "template") {
    return "Home session active. Open Home to continue.";
  }

  return "Routine session active. Open Routines to continue.";
}

function foreignSessionBlocksStart(session?: AgentSession | null) {
  return Boolean(
    session?.running ||
      session?.awaitingNavigation ||
      session?.pausedReason ||
      session?.stopRequested ||
      codexChatIsOpen(session),
  );
}

function codexChatIsOpen(session?: AgentSession | null) {
  return session?.runKind === "codex" &&
    ["connecting", "running", "idle", "awaiting_user", "paused_read_only", "stopping"].includes(session.codexStatus || "");
}

function applyEventToSession(
  prev: AgentSession | null,
  event: AgentEvent,
): AgentSession | null {
  const next: AgentSession = {
    ...(prev || {}),
  };

  switch (event.kind) {
    case "loop_started":
    case "loop_resumed":
      if (event.kind === "loop_started") {
        delete next.adapterMintOutcome;
        delete next.activePlanner;
        delete next.mintPhase;
      }
      next.running = true;
      next.awaitingNavigation = false;
      next.pausedReason = null;
      next.stopRequested = false;
      break;

    case "step_started":
      next.running = true;
      next.awaitingNavigation = false;
      next.pausedReason = null;
      if (typeof event.step === "number") next.step = event.step;
      if (event.activePlanner) next.activePlanner = event.activePlanner;
      break;

    case "state_extracted":
    case "planner_output":
    case "adapter_mint_progress":
    case "action_planned":
    case "execution_result":
      next.running = true;
      next.awaitingNavigation = false;
      if (typeof event.step === "number") next.step = event.step;
      if (event.url) next.lastKnownUrl = event.url;
      if (event.activePlanner) next.activePlanner = event.activePlanner;
      if (event.mintPhase) next.mintPhase = event.mintPhase;
      break;

    case "awaiting_navigation":
      next.running = false;
      next.awaitingNavigation = true;
      next.pausedReason = null;
      if (typeof event.step === "number") next.pendingStep = event.step;
      if (event.url) next.lastKnownUrl = event.url;
      break;

    case "navigation_completed":
      next.awaitingNavigation = false;
      next.running = true;
      next.pendingStep = null;
      if (event.url) next.lastKnownUrl = event.url;
      break;

    case "navigation_resume_blocked":
      next.running = false;
      next.awaitingNavigation = false;
      break;

    case "stop_requested":
      next.stopRequested = true;
      break;

    case "stopped_by_user":
      next.running = false;
      next.awaitingNavigation = false;
      next.stopRequested = false;
      next.pausedReason = "forced_stop";
      break;

    case "paused":
      next.running = false;
      next.awaitingNavigation = false;
      next.stopRequested = false;
      next.pausedReason = event.reason || "paused";
      if (event.reason === "awaiting_access") {
        next.pendingAccessSurface = normalizeSurface((event as any).surface);
      }
      if (typeof event.step === "number") next.pendingStep = event.step;
      break;

    case "human_hint":
      next.pausedReason = null;
      break;

    case "success_confirmed":
      next.running = false;
      next.awaitingNavigation = false;
      next.pausedReason = null;
      next.stopRequested = false;
      break;

    case "success_rejected":
      next.running = true;
      next.awaitingNavigation = false;
      next.pausedReason = null;
      next.stopRequested = false;
      break;

    case "template_queue_started":
    case "template_item_started":
      next.running = true;
      next.awaitingNavigation = false;
      next.pausedReason = null;
      next.stopRequested = false;
      if (event.queue) next.templateQueue = event.queue;
      break;

    case "template_item_completed":
      if (event.queue) next.templateQueue = event.queue;
      break;

    case "template_queue_finished":
      next.running = false;
      next.awaitingNavigation = false;
      next.pausedReason = null;
      next.stopRequested = false;
      if (event.queue) next.templateQueue = event.queue;
      break;

    case "max_steps_reached":
    case "fatal_error":
    case "adapter_mint_handoff":
    case "adapter_mint_outcome":
    case "session_reset":
      if (event.kind === "adapter_mint_handoff" && Number.isInteger(event.nextStep)) {
        next.running = true;
        if (event.activePlanner) next.activePlanner = event.activePlanner;
        delete next.mintPhase;
        break;
      }
      next.running = false;
      next.awaitingNavigation = false;
      next.pausedReason = null;
      next.stopRequested = false;
      if (event.kind === "adapter_mint_handoff" || event.kind === "adapter_mint_outcome") {
        next.adapterMintOutcome = event.outcome;
        if (event.activePlanner) next.activePlanner = event.activePlanner;
        delete next.mintPhase;
      }
      if (event.kind === "session_reset") {
        delete next.adapterMintOutcome;
        delete next.activePlanner;
        delete next.mintPhase;
      }
      break;

    case "session_attached":
      if (typeof event.fromTabId === "number") {
        next.movedFromTabId = event.fromTabId;
      }
      break;

    case "session_detached":
      if (typeof event.toTabId === "number") {
        next.movedToTabId = event.toTabId;
      }
      break;
  }

  return next;
}

export function deriveEffectiveSessionState(
  session: AgentSession | null,
  lastEvent: AgentEvent | null,
) {
  const runningFromSession = Boolean(session?.running);
  const awaitingNavigationFromSession = Boolean(session?.awaitingNavigation);
  const pausedReasonFromSession = session?.pausedReason || null;

  if (session?.runKind === "codex") {
    return {
      isRunning: runningFromSession,
      isAwaitingNavigation: false,
      pausedReason: null,
      isPaused: false,
    };
  }

  let inferredRunning = runningFromSession;
  let inferredAwaitingNavigation = awaitingNavigationFromSession;
  let inferredPausedReason = pausedReasonFromSession;

  if (
    lastEvent &&
    [
      "success_confirmed",
      "template_queue_finished",
      "session_reset",
      "fatal_error",
      "max_steps_reached",
      "adapter_mint_outcome",
    ].includes(lastEvent.kind)
  ) {
    inferredRunning = false;
    inferredAwaitingNavigation = false;
    inferredPausedReason = null;
  }

  if (lastEvent?.kind === "adapter_mint_handoff") {
    inferredRunning = Number.isInteger(lastEvent.nextStep);
    if (!inferredRunning) {
      inferredAwaitingNavigation = false;
      inferredPausedReason = null;
    }
  }

  if (lastEvent?.kind === "stopped_by_user") {
    inferredRunning = false;
    inferredAwaitingNavigation = false;
    inferredPausedReason = "forced_stop";
  }

  if (lastEvent?.kind === "paused") {
    inferredRunning = false;
    inferredAwaitingNavigation = false;
    inferredPausedReason = lastEvent.reason || "paused";
  }

  if (lastEvent?.kind === "awaiting_navigation") {
    inferredRunning = false;
    inferredAwaitingNavigation = true;
    inferredPausedReason = null;
  }

  if (!session && lastEvent) {
    if (
      [
        "loop_started",
        "loop_resumed",
        "step_started",
        "state_extracted",
        "planner_output",
        "adapter_mint_progress",
        "action_planned",
        "execution_result",
        "navigation_completed",
        "success_rejected",
        "template_queue_started",
        "template_item_started",
      ].includes(lastEvent.kind)
    ) {
      inferredRunning = true;
      inferredAwaitingNavigation = false;
      inferredPausedReason = null;
    }

  }

  return {
    isRunning: inferredRunning,
    isAwaitingNavigation: inferredAwaitingNavigation,
    pausedReason: inferredPausedReason,
    isPaused: Boolean(inferredPausedReason),
  };
}

export function useAgentRunController({
  launchRequest,
  onLaunchRequestHandled,
  sessionScope,
}: UseAgentRunControllerArgs = {}) {
  const [goal, setGoal] = useState("");
  const [artifactFileName, setArtifactFileName] = useState<string | null>(null);
  const [preRunDisclosureOpened, setPreRunDisclosureOpened] = useState(false);
  const [preRunSurface, setPreRunSurface] =
    useState<Surface>(BROWSER_DOM_SURFACE);
  const [pendingStartOverrides, setPendingStartOverrides] =
    useState<StartOverrides | null>(null);
  const [pendingTemplateQueueStart, setPendingTemplateQueueStart] =
    useState<TemplateQueueStartRequest | null>(null);
  const [pendingAccessResume, setPendingAccessResume] =
    useState<PendingAccessResume | null>(null);

  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [attachedTabId, setAttachedTabId] = useState<number | null>(null);
  const [session, setSession] = useState<AgentSession | null>(null);
  const [foreignSession, setForeignSession] = useState<AgentSession | null>(
    null,
  );
  const activeCodexRunId = session?.runKind === "codex" ? session.runId : undefined;
  const refreshSequence = useRef(0);
  const appliedRefresh = useRef(0);

  const {
    status,
    setStatus,
    error,
    setError,
    busyAction,
    setBusyAction,
    eventLog,
    setEventLog,
    hint,
    setHint,
    startAgentRun,
    stopAgentRun,
    acceptAgentSuccess,
    rejectAgentSuccess,
    sendAgentHint,
    resetAgentSession,
    runAction,
  } = useAgentUX();

  const ensureActiveTabId = useCallback(async () => {
    if (activeTabId != null) return activeTabId;

    const tabId = await getActiveTabId();
    setActiveTabId(tabId);
    return tabId;
  }, [activeTabId]);

  const resolveStartSurface = useCallback(
    async (tabId: number, requestedSurface?: Surface) => {
      if (requestedSurface) return requestedSurface;
      return getTabSurface(tabId);
    },
    [],
  );

  const getSessionForTab = useCallback(async (tabId: number) => {
    const response = await chrome.runtime.sendMessage({
      type: "WEBGPT_GET_SESSION",
      tabId,
    });

    if (!response?.ok || !response?.session) {
      throw new Error(response?.error || "Unable to read session.");
    }

    return response.session as AgentSession;
  }, []);

  const readSessionTarget = useCallback(async (currentActiveTabId: number) => {
    let tabId = currentActiveTabId;
    let currentSession = await getSessionForTab(tabId);

    if (
      currentSession.movedToTabId &&
      Number.isInteger(currentSession.movedToTabId)
    ) {
      tabId = currentSession.movedToTabId;
      currentSession = await getSessionForTab(tabId);
    }

    const liveTabId = currentSession.attachedTabId || tabId;
    return {
      tabId: liveTabId,
      session: currentSession,
      activeTabId: currentActiveTabId,
    };
  }, [getSessionForTab]);

  const resolveSessionTarget = useCallback(async () => {
    const currentActiveTabId = await getActiveTabId();
    setActiveTabId(currentActiveTabId);
    const target = await readSessionTarget(currentActiveTabId);
    setAttachedTabId(target.tabId);
    return target;
  }, [readSessionTarget]);

  const isCurrentCodexChat = useCallback(async (tabId: number, runId: string) => {
    const target = await readSessionTarget(await getActiveTabId());
    return target.tabId === tabId &&
      target.session.runKind === "codex" &&
      target.session.runId === runId &&
      target.activeTabId === await getActiveTabId();
  }, [readSessionTarget]);

  const handleAccessRequiredResponse = useCallback(
    (response: any, tabId: number) => {
      const result = response?.result || response;
      if (!result?.accessRequired) return false;

      const surface = normalizeSurface(result.surface);
      setPendingAccessResume({ tabId });
      setPendingStartOverrides(null);
      setPendingTemplateQueueStart(null);
      setPreRunSurface(surface);
      setPreRunDisclosureOpened(true);
      setStatus(result.message || "Review access before continuing.");
      setSession((prev) => ({
        ...(prev || {}),
        attachedTabId: tabId,
        running: false,
        awaitingNavigation: false,
        pausedReason: "awaiting_access",
        pendingAccessSurface: surface,
      }));
      return true;
    },
    [setStatus],
  );

  const refreshSessionView = useCallback(async (codexTarget?: CodexRunTarget) => {
    const refreshId = ++refreshSequence.current;
    try {
      const currentActiveTabId = await getActiveTabId();
      const { tabId, session: nextSession } = await readSessionTarget(currentActiveTabId);

      if (codexTarget && (
        codexTarget.tabId !== tabId ||
        nextSession.runKind !== "codex" ||
        nextSession.runId !== codexTarget.runId
      )) return;
      if (currentActiveTabId !== await getActiveTabId() || refreshId < appliedRefresh.current) {
        return;
      }

      appliedRefresh.current = refreshId;
      setActiveTabId(currentActiveTabId);
      setError(null);

      if (!sessionMatchesScope(nextSession, sessionScope)) {
        setSession(null);
        setForeignSession(nextSession);
        setEventLog([]);
        setAttachedTabId(nextSession.attachedTabId || tabId);
        setStatus(foreignSessionStatusText(sessionScope));
        if (sessionScope === "home") {
          setGoal("");
        }
        return;
      }

      setForeignSession(null);
      setSession(nextSession);
      setStatus(sessionStatusText(nextSession));
      if (nextSession.runKind === "codex") {
        setEventLog((current) => current.length ? [] : current);
      } else {
        setEventLog(nextSession.events || []);
      }
      setAttachedTabId(nextSession.attachedTabId || tabId);
      setGoal(nextSession.goal || "");

      if (nextSession.pausedReason === "awaiting_access") {
        setPendingAccessResume({ tabId: nextSession.attachedTabId || tabId });
        setPreRunSurface(normalizeSurface(nextSession.pendingAccessSurface));
        setPreRunDisclosureOpened(true);
      }
    } catch (err: any) {
      if (codexTarget || refreshId < appliedRefresh.current) return;
      setError(err?.message || String(err));
      setStatus(err?.message || "Failed to refresh session");
    }
  }, [readSessionTarget, sessionScope, setError, setEventLog, setGoal, setStatus]);

  useEffect(() => {
    void refreshSessionView();
  }, [refreshSessionView]);

  useEffect(() => {
    const handleCodexEvent = (message: any) => {
      const event = message?.event;
      if (message?.type !== "WEBGPT_AGENT_EVENT" || event?.runKind !== "codex" ||
          !Number.isInteger(message.tabId) || typeof event.runId !== "string" || !event.runId) return;
      void refreshSessionView({ tabId: message.tabId, runId: event.runId });
    };

    chrome.runtime.onMessage.addListener(handleCodexEvent);
    return () => chrome.runtime.onMessage.removeListener(handleCodexEvent);
  }, [refreshSessionView]);

  useEffect(() => {
    const refreshActiveTab = async () => {
      try {
        const tabId = await getActiveTabId();
        setActiveTabId(tabId);
      } catch {
        // ignore
      }
    };

    void refreshActiveTab();

    const handleActivated = () => {
      void refreshSessionView();
    };

    const handleUpdated = (
      _tabId: number,
      changeInfo: { status?: string },
      tab: { active?: boolean },
    ) => {
      if (tab?.active || changeInfo?.status === "complete") {
        void refreshSessionView();
      }
    };

    chrome.tabs.onActivated.addListener(handleActivated);
    chrome.tabs.onUpdated.addListener(handleUpdated);

    return () => {
      chrome.tabs.onActivated.removeListener(handleActivated);
      chrome.tabs.onUpdated.removeListener(handleUpdated);
    };
  }, [refreshSessionView]);

  useEffect(() => {
    const lastEvent = eventLog[eventLog.length - 1] as AgentEvent | undefined;
    if (!lastEvent || session?.runKind === "codex") return;
    if (foreignSession) {
      setEventLog([]);
      return;
    }

    setSession((prev) => prev?.runKind === "codex" ? prev : applyEventToSession(prev, lastEvent));

    if (lastEvent.kind === "session_reset") {
      setAttachedTabId(null);
    }

    if (
      lastEvent.kind === "session_detached" &&
      typeof lastEvent.toTabId === "number"
    ) {
      setAttachedTabId(lastEvent.toTabId);
    }
  }, [eventLog, foreignSession, session?.runKind, setEventLog]);

  useEffect(() => {
    if (session) {
      setStatus(sessionStatusText(session));
    }
  }, [session, setStatus]);

  const startAgentAfterPreRunChecks = useCallback(
    async (overrides: StartOverrides = {}, selectedTabId?: number) => {
      const tabId = selectedTabId ?? (await ensureActiveTabId());

      const effectiveGoal = overrides.goal ?? goal ?? "";
      const effectiveArtifactFileName =
        overrides.artifactFileName ?? artifactFileName ?? null;
      const effectiveSurface = await resolveStartSurface(
        tabId,
        overrides.surface,
      );

      const response = await startAgentRun(
        {
          tabId,
          goal: effectiveGoal,
          artifactFileName: effectiveArtifactFileName,
          inputValues: overrides.inputValues,
          isTemplate: Boolean(overrides.isTemplate),
          surface: effectiveSurface,
          attachments: overrides.attachments || [],
          plannerClient: overrides.plannerClient,
        },
        overrides.options,
      );

      if (!response?.ok) return response;

      if (handleAccessRequiredResponse(response, tabId)) {
        return response;
      }

      if (response.result?.runKind === "codex" && response.result.runId) {
        await refreshSessionView({ tabId, runId: response.result.runId });
        return response;
      }

      setAttachedTabId(tabId);
      setForeignSession(null);
      const outcome = response.result?.adapterMintOutcome;
      setSession((prev) => ({
        ...(prev?.runKind === "codex" ? {} : prev || {}),
        goal: effectiveGoal,
        attachedTabId: tabId,
        surface: effectiveSurface,
        running: !outcome,
        adapterMintOutcome: outcome,
        awaitingNavigation: false,
        pausedReason: null,
        stopRequested: false,
      }));

      return response;
    },
    [
      artifactFileName,
      ensureActiveTabId,
      goal,
      handleAccessRequiredResponse,
      refreshSessionView,
      resolveStartSurface,
      startAgentRun,
    ],
  );

  const startTemplateQueueAfterPreRunChecks = useCallback(
    async (request: TemplateQueueStartRequest) => {
      const tabId = await ensureActiveTabId();
      const effectiveSurface = await resolveStartSurface(
        tabId,
        request.surface,
      );

      return runAction(
        "start",
        async () => {
          if (request.options?.clearEvents ?? true) {
            setEventLog([]);
          }

          const response = await chrome.runtime.sendMessage({
            type: "WEBGPT_START_TEMPLATE_QUEUE",
            tabId,
            plannerClient: "classic",
            goalTemplate: request.goalTemplate || "",
            inputSchema: request.inputSchema || [],
            inputValues: request.inputValues || {},
            artifactFileName: request.artifactFileName || "",
            surface: effectiveSurface,
          });

          if (!response?.ok) {
            throw new Error(
              response?.error || "Failed to start template queue.",
            );
          }

          if (handleAccessRequiredResponse(response, tabId)) {
            return response;
          }

          const result = response.result || {};
          setAttachedTabId(tabId);
          setForeignSession(null);
          setSession((prev) => ({
            ...(prev?.runKind === "codex" ? {} : prev || {}),
            goal: result.item?.goal || request.goalTemplate || "",
            attachedTabId: tabId,
            surface: effectiveSurface,
            running: true,
            awaitingNavigation: false,
            pausedReason: null,
            stopRequested: false,
            templateRunId: result.templateRunId || "",
            templateQueue: result.queue || null,
          }));

          return response;
        },
        {
          pendingStatus:
            request.options?.pendingStatus || "Starting template queue...",
          successStatus:
            request.options?.successStatus || "Template queue started.",
        },
      );
    },
    [
      ensureActiveTabId,
      handleAccessRequiredResponse,
      resolveStartSurface,
      runAction,
      setEventLog,
    ],
  );

  const handleStart = useCallback(
    async (overrides: StartOverrides = {}) => {
      const tabId = await getActiveTabId();
      setActiveTabId(tabId);
      const surface = await resolveStartSurface(tabId, overrides.surface);

      if (surface === GOOGLE_SHEETS_SURFACE || surface === MICROSOFT_EXCEL_SURFACE) {
        const authStatus =
          surface === GOOGLE_SHEETS_SURFACE
            ? await getGoogleSheetsAuthStatus()
            : await getMicrosoftExcelAuthStatus();
        const surfaceLabel =
          surface === GOOGLE_SHEETS_SURFACE ? "Google Sheets" : "Microsoft Excel";

        if (authStatus.configMissing) {
          const message =
            authStatus.error || `${surfaceLabel} OAuth is not configured.`;
          setError(message);
          setStatus(message);
          return {
            ok: false,
            requiresSurfaceAuth: true,
          };
        }

        setPendingStartOverrides({ ...overrides, surface, plannerClient: "classic" });
        setPreRunSurface(surface);
        setPreRunDisclosureOpened(true);
        setStatus(
          authStatus.authenticated
            ? `Review ${surfaceLabel} access before starting.`
            : `Connect ${surfaceLabel} before starting.`,
        );
        return {
          ok: false,
          requiresSurfaceAuth: true,
        };
      }

      if (canStartCodexBrowserChat({
        ...overrides,
        surface,
        artifactFileName: overrides.artifactFileName ?? artifactFileName,
        codexBrowserAvailable: surface === BROWSER_DOM_SURFACE && await isCodexBrowserConfigured(),
      })) {
        return startAgentAfterPreRunChecks({ ...overrides, surface, plannerClient: "codex" }, tabId);
      }

      const classicStart = { ...overrides, surface, plannerClient: "classic" as const };
      const disclosureAccepted = await hasAcceptedPreRunDisclosure();
      const hasHostAccess = await hasWebGptHostAccess();

      if (!disclosureAccepted || !hasHostAccess) {
        setPendingStartOverrides(classicStart);
        setPreRunSurface(surface);
        setPreRunDisclosureOpened(true);
        setStatus("Review WebGPT access before starting.");
        return {
          ok: false,
          requiresDisclosure: true,
        };
      }

      return startAgentAfterPreRunChecks(classicStart, tabId);
    },
    [
      artifactFileName,
      resolveStartSurface,
      setActiveTabId,
      setError,
      setStatus,
      startAgentAfterPreRunChecks,
    ],
  );

  const handleStartTemplateQueue = useCallback(
    async (request: TemplateQueueStartRequest) => {
      const tabId = await ensureActiveTabId();
      const surface = await resolveStartSurface(tabId, request.surface);

      if (surface === GOOGLE_SHEETS_SURFACE || surface === MICROSOFT_EXCEL_SURFACE) {
        const authStatus =
          surface === GOOGLE_SHEETS_SURFACE
            ? await getGoogleSheetsAuthStatus()
            : await getMicrosoftExcelAuthStatus();
        const surfaceLabel =
          surface === GOOGLE_SHEETS_SURFACE ? "Google Sheets" : "Microsoft Excel";

        if (authStatus.configMissing) {
          const message =
            authStatus.error || `${surfaceLabel} OAuth is not configured.`;
          setError(message);
          setStatus(message);
          return {
            ok: false,
            requiresSurfaceAuth: true,
          };
        }

        setPendingTemplateQueueStart({ ...request, surface });
        setPendingStartOverrides(null);
        setPreRunSurface(surface);
        setPreRunDisclosureOpened(true);
        setStatus(
          authStatus.authenticated
            ? `Review ${surfaceLabel} access before starting.`
            : `Connect ${surfaceLabel} before starting.`,
        );
        return {
          ok: false,
          requiresSurfaceAuth: true,
        };
      }

      const disclosureAccepted = await hasAcceptedPreRunDisclosure();
      const hasHostAccess = await hasWebGptHostAccess();

      if (!disclosureAccepted || !hasHostAccess) {
        setPendingTemplateQueueStart({ ...request, surface });
        setPendingStartOverrides(null);
        setPreRunSurface(surface);
        setPreRunDisclosureOpened(true);
        setStatus("Review WebGPT access before starting.");
        return {
          ok: false,
          requiresDisclosure: true,
        };
      }

      return startTemplateQueueAfterPreRunChecks({ ...request, surface });
    },
    [
      ensureActiveTabId,
      resolveStartSurface,
      setError,
      setStatus,
      startTemplateQueueAfterPreRunChecks,
    ],
  );

  const resumeAfterAccessChecks = useCallback(
    async (tabId: number) => {
      const response = await runAction(
        "start",
        async () => {
          const resumeResponse = await resumeAfterAccess(tabId);
          if (handleAccessRequiredResponse(resumeResponse, tabId)) {
            return resumeResponse;
          }

          setSession((prev) => ({
            ...(prev || {}),
            attachedTabId: tabId,
            running: true,
            awaitingNavigation: false,
            pausedReason: null,
            pendingAccessSurface: "",
            pendingAccessCommand: null,
          }));

          return resumeResponse;
        },
        {
          pendingStatus: "Resuming agent...",
          successStatus: "Agent resumed.",
        },
      );

      return response;
    },
    [handleAccessRequiredResponse, runAction],
  );

  const handlePreRunDisclosureCancel = useCallback(() => {
    const wasAccessResume = Boolean(pendingAccessResume);
    setPreRunDisclosureOpened(false);
    setPendingStartOverrides(null);
    setPendingTemplateQueueStart(null);
    setPendingAccessResume(null);
    setPreRunSurface(BROWSER_DOM_SURFACE);
    setStatus(wasAccessResume ? "Access cancelled." : "Start cancelled.");
  }, [pendingAccessResume, setStatus]);

  const handlePreRunDisclosureAccept = useCallback(async () => {
    try {
      setBusyAction("permissions");
      setError(null);
      setStatus(
        preRunSurface === GOOGLE_SHEETS_SURFACE
          ? "Connecting Google Sheets..."
          : preRunSurface === MICROSOFT_EXCEL_SURFACE
            ? "Connecting Microsoft Excel..."
          : "Requesting website access...",
      );

      if (preRunSurface === GOOGLE_SHEETS_SURFACE) {
        await connectGoogleSheets();
      } else if (preRunSurface === MICROSOFT_EXCEL_SURFACE) {
        await connectMicrosoftExcel();
      } else {
        const granted = await requestWebGptHostAccess();

        if (!granted) {
          throw new Error(
            "Website access was not granted. WebGPT needs this to run on pages you choose.",
          );
        }

        await setAcceptedPreRunDisclosure();
      }

      const overrides = pendingStartOverrides || {};
      const templateQueueRequest = pendingTemplateQueueStart;
      const accessResume = pendingAccessResume;
      setPreRunDisclosureOpened(false);
      setPendingStartOverrides(null);
      setPendingTemplateQueueStart(null);
      setPendingAccessResume(null);
      setPreRunSurface(BROWSER_DOM_SURFACE);

      if (accessResume) {
        await resumeAfterAccessChecks(accessResume.tabId);
      } else if (templateQueueRequest) {
        await startTemplateQueueAfterPreRunChecks(templateQueueRequest);
      } else {
        await startAgentAfterPreRunChecks(overrides);
      }
    } catch (err: any) {
      setError(err?.message || String(err));
      setStatus(err?.message || "Could not start WebGPT.");
    } finally {
      setBusyAction(null);
    }
  }, [
    pendingStartOverrides,
    pendingTemplateQueueStart,
    pendingAccessResume,
    preRunSurface,
    resumeAfterAccessChecks,
    setBusyAction,
    setError,
    setStatus,
    startAgentAfterPreRunChecks,
    startTemplateQueueAfterPreRunChecks,
  ]);

  const canInterruptCodex = Boolean(activeCodexRunId && session?.codexCanInterrupt &&
    session.codexStatus !== "stopping" && !busyAction);

  const handleStop = useCallback(async () => {
    const tabId = attachedTabId ?? activeTabId ?? (await getActiveTabId());

    if (activeCodexRunId && (!canInterruptCodex || !await isCurrentCodexChat(tabId, activeCodexRunId))) return null;
    const response = await stopAgentRun(tabId, activeCodexRunId ? { runId: activeCodexRunId } : undefined);

    if (!response?.ok) return response;

    if (response.runKind === "codex" && response.runId) {
      await refreshSessionView({ tabId, runId: response.runId });
      return response;
    }

    setSession((prev) => {
      if (prev?.runKind === "codex") return prev;
      return {
        ...(prev || {}),
        attachedTabId: tabId,
        running: false,
        awaitingNavigation: false,
        pausedReason: "forced_stop",
        stopRequested: false,
      };
    });

    return response;
  }, [activeCodexRunId, activeTabId, attachedTabId, canInterruptCodex, isCurrentCodexChat, refreshSessionView, stopAgentRun]);

  const handleCodexSubmit = useCallback(async (text: string, messageId: string) => {
    const runId = session?.runId;
    const tabId = session?.attachedTabId ?? attachedTabId;
    const promptId = session?.codexStatus === "awaiting_user" ? session.codexPrompt?.id : undefined;
    const readyForMessage = session?.codexStatus === "idle" || session?.codexStatus === "paused_read_only";
    if (session?.runKind !== "codex" || !runId || tabId == null || session.running || (!readyForMessage && !promptId)) return false;

    return Boolean(await runAction("codexSend", async () => {
      if (!await isCurrentCodexChat(tabId, runId)) throw new Error("Return to the chat's browser tab.");
      const response = await chrome.runtime.sendMessage({
        tabId,
        runId,
        text,
        ...(promptId
          ? { type: "WEBGPT_CODEX_ANSWER", promptId }
          : { type: "WEBGPT_CODEX_SEND_MESSAGE", messageId }),
      });
      if (!response?.ok || response.runKind !== "codex" || response.runId !== runId) {
        throw new Error(response?.error || "The Codex message could not be sent.");
      }
      await refreshSessionView({ tabId, runId });
      return true;
    }));
  }, [attachedTabId, isCurrentCodexChat, refreshSessionView, runAction, session]);

  const handleRefresh = useCallback(async () => {
    try {
      setBusyAction("refresh");
      setStatus("Refreshing session...");
      await refreshSessionView();
    } catch (err: any) {
      setError(err?.message || String(err));
      setStatus(err?.message || "Failed to refresh session");
    } finally {
      setBusyAction(null);
    }
  }, [refreshSessionView, setBusyAction, setError, setStatus]);

  const handleAttachToActiveTab = useCallback(async () => {
    return runAction(
      "attach",
      async () => {
        const sourceTabId = attachedTabId ?? (await ensureActiveTabId());

        const response = await chrome.runtime.sendMessage({
          type: "WEBGPT_ATTACH_TO_ACTIVE_TAB",
          tabId: sourceTabId,
        });

        if (!response?.ok) {
          throw new Error(
            response?.error || "Failed to attach session to active tab.",
          );
        }

        const nextAttachedTabId =
          response.result?.attachedTabId ?? (await getActiveTabId());

        setAttachedTabId(nextAttachedTabId);
        setSession((prev) => ({
          ...(prev || {}),
          attachedTabId: nextAttachedTabId,
          movedToTabId: null,
        }));

        await refreshSessionView();

        return response;
      },
      {
        pendingStatus: "Attaching session to active tab...",
        successStatus: "Agent attached.",
      },
    );
  }, [attachedTabId, ensureActiveTabId, refreshSessionView, runAction]);

  const handleSendHint = useCallback(async () => {
    const { tabId } = await resolveSessionTarget();

    const response = await sendAgentHint({
      tabId,
      hint: hint || "",
    });

    if (!response?.ok) return response;

    const outcome = response.result?.adapterMintOutcome;
    setSession((prev) => ({
      ...(prev || {}),
      pausedReason: null,
      running: !outcome,
      ...(outcome && { adapterMintOutcome: outcome }),
    }));

    return response;
  }, [hint, resolveSessionTarget, sendAgentHint]);

  const handleAcceptSuccess = useCallback(async () => {
    const { tabId } = await resolveSessionTarget();

    const response = await acceptAgentSuccess(tabId);

    if (!response?.ok) return response;

    setSession((prev) => ({
      ...(prev || {}),
      pausedReason: null,
      running: false,
      awaitingNavigation: false,
      stopRequested: false,
    }));

    return response;
  }, [acceptAgentSuccess, resolveSessionTarget]);

  const handleRejectSuccess = useCallback(async () => {
    const { tabId } = await resolveSessionTarget();

    const response = await rejectAgentSuccess({
      tabId,
      hint: hint || "",
    });

    if (!response?.ok) return response;

    setSession((prev) => ({
      ...(prev || {}),
      pausedReason: null,
      running: true,
      awaitingNavigation: false,
    }));

    return response;
  }, [hint, rejectAgentSuccess, resolveSessionTarget]);

  const handleReset = useCallback(async () => {
    const tabId = attachedTabId ?? activeTabId ?? (await getActiveTabId());

    if (activeCodexRunId && !await isCurrentCodexChat(tabId, activeCodexRunId)) return null;
    const response = await resetAgentSession(tabId);

    if (!response?.ok) return response;

    appliedRefresh.current = ++refreshSequence.current;
    if (activeCodexRunId) {
      setArtifactFileName(null);
      await refreshSessionView();
    } else {
      setSession(null);
      setAttachedTabId(null);
    }

    return response;
  }, [activeCodexRunId, activeTabId, attachedTabId, isCurrentCodexChat, refreshSessionView, resetAgentSession]);

  const applyLaunchRequest = useCallback(
    (request: RunLaunchRequest) => {
      setGoal(request.goal || "");
      setArtifactFileName(request.artifactFileName || null);
      setStatus("Loaded saved artifact.");
      setEventLog([]);
      setError(null);
    },
    [setError, setEventLog, setStatus],
  );

  const autoStartLaunchRequest = useCallback(
    async (request: RunLaunchRequest) => {
      await handleStart({
        goal: request.goal || "",
        artifactFileName: request.artifactFileName || null,
      });
    },
    [handleStart],
  );

  useAgentLaunchRequest({
    launchRequest,
    onLaunchRequestHandled,
    applyLaunchRequest,
    autoStartLaunchRequest,
  });

  const visibleEvents = session?.runKind === "codex" ? session.events || [] : eventLog;
  const lastEvent = (visibleEvents[visibleEvents.length - 1] || null) as AgentEvent | null;

  const { isRunning, isAwaitingNavigation, pausedReason } = useMemo(
    () => deriveEffectiveSessionState(session, lastEvent),
    [session, lastEvent],
  );

  const awaitingConfirmation =
    pausedReason === "awaiting_success_confirmation" ||
    (session?.runKind !== "codex" && lastEvent?.kind === "paused" &&
      lastEvent?.reason === "awaiting_success_confirmation");

  const awaitingHumanHint =
    pausedReason === "awaiting_human_hint" ||
    (session?.runKind !== "codex" && lastEvent?.kind === "paused" &&
      lastEvent?.reason === "awaiting_human_hint");

  const hasGoal = Boolean(goal.trim());

  const canStart =
    hasGoal &&
    !isRunning &&
    !isAwaitingNavigation &&
    !awaitingHumanHint &&
    !foreignSessionBlocksStart(foreignSession) &&
    busyAction !== "start";

  const openCodexChat = codexChatIsOpen(session);
  const runHasStarted = isRunning || openCodexChat || isAwaitingNavigation || busyAction === "start";

  const canStop = session?.runKind === "codex"
    ? canInterruptCodex
    : runHasStarted && !session?.stopRequested && busyAction !== "stop";

  const canRefresh = busyAction !== "refresh";

  const canAttach =
    !isRunning && !openCodexChat && !isAwaitingNavigation && busyAction !== "attach";

  const hasSessionToReset = Boolean(session || eventLog.length > 0);

  const canReset = hasSessionToReset && busyAction !== "reset";

  return {
    goal,
    setGoal,
    artifactFileName,
    preRunDisclosureOpened,
    preRunSurface,

    activeTabId,
    attachedTabId,
    session,

    status: session?.runKind === "codex" ? sessionStatusText(session) : status,
    error,
    busyAction,
    hint,
    setHint,
    eventLog: visibleEvents,

    lastEvent,
    isRunning,
    isAwaitingNavigation,
    pausedReason,
    awaitingConfirmation,
    awaitingHumanHint,

    canStart,
    canStop,
    canRefresh,
    canAttach,
    canReset,

    handleStart,
    handleStartTemplateQueue,
    handlePreRunDisclosureAccept,
    handlePreRunDisclosureCancel,
    handleStop,
    handleCodexSubmit,
    handleRefresh,
    handleAttachToActiveTab,
    handleSendHint,
    handleAcceptSuccess,
    handleRejectSuccess,
    handleReset,
    refreshSessionView,

    setStatus,
    setError,
    setEventLog,
  };
}
