/* eslint-disable @typescript-eslint/no-explicit-any */
import { useCallback } from "react";
declare const chrome: any;

const CLASSIC_PLANNER_KEY = "webgpt_prefer_classic_planner";

export async function readClassicPlannerPreference(): Promise<boolean> {
  const stored = await chrome.storage.local.get(CLASSIC_PLANNER_KEY);
  return stored?.[CLASSIC_PLANNER_KEY] === true;
}

export async function writeClassicPlannerPreference(value: boolean) {
  await chrome.storage.local.set({ [CLASSIC_PLANNER_KEY]: value });
}

export type ProfileAttachmentRole = "resume" | "cover_letter";

export type AttachmentPayload = {
  name: string;
  mimeType: string;
  size: number;
  role?: ProfileAttachmentRole;
  purpose?: "auto" | "profile";
  contentBase64: string;
};

export type ProfileAttachmentPayload = AttachmentPayload & {
  role: ProfileAttachmentRole;
};

export type StartAgentRequest = {
  tabId: number;
  goal: string;
  artifactFileName?: string | null;
  inputValues?: Record<string, string[]>;
  isTemplate?: boolean;
  surface?: string;
  attachments?: AttachmentPayload[];
  profileAttachments?: ProfileAttachmentPayload[];
  plannerClient?: "classic";
};

export type AdapterMintOutcome = {
  status: "draft_saved" | "waiting_for_adapter" | "not_applicable" | "blocked" | "interrupted";
};

export type AdapterMintPhase = "exploring" | "drafting" | "reviewing_draft";

export function adapterMintStatusText(phase?: AdapterMintPhase) {
  switch (phase) {
    case "exploring": return "Pomerado is exploring the page";
    case "drafting": return "Pomerado is writing the adapter draft";
    case "reviewing_draft": return "Reviewing the adapter source";
    default: return "Pomerado is preparing a site adapter";
  }
}

export type AgentRunResult = {
  adapterMintOutcome?: AdapterMintOutcome;
  runKind?: "codex";
  runId?: string;
};

export type AgentStopResponse = {
  ok?: boolean;
  error?: string;
  runKind?: "codex";
  runId?: string;
};

async function sendToWorker<T = any>(message: any): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response: T) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

export async function isCodexBrowserConfigured() {
  const response = await sendToWorker<{ ok?: boolean; config?: { codexBrowserAvailable?: boolean } }>({
    type: "WEBGPT_GET_BACKEND_CONFIG",
  });
  return response?.ok === true && response.config?.codexBrowserAvailable === true;
}

export function useAgentActions() {
  const startRun = useCallback(
    async ({
      tabId,
      goal,
      artifactFileName,
      inputValues,
      isTemplate,
      surface,
      attachments,
      profileAttachments,
      plannerClient,
    }: StartAgentRequest) => {
      return sendToWorker<{
        ok?: boolean;
        error?: string;
        result?: AgentRunResult;
      }>({
        type: "WEBGPT_START_AGENT",
        tabId,
        goal,
        artifactFileName: artifactFileName || null,
        inputValues: inputValues || {},
        isTemplate: isTemplate || false,
        surface: surface || "",
        attachments: attachments || [],
        profileAttachments: profileAttachments || [],
        ...(plannerClient && { plannerClient }),
      });
    },
    [],
  );

  const stopRun = useCallback(async (tabId: number) => {
    return sendToWorker<AgentStopResponse>({
      type: "WEBGPT_STOP_AGENT",
      tabId,
    });
  }, []);

  const acceptSuccess = useCallback(async (tabId: number) => {
    return sendToWorker<{
      ok?: boolean;
      error?: string;
      result?: {
        completed?: boolean;
        summary?: string;
        finalResult?: any;
      };
    }>({
      type: "WEBGPT_CONFIRM_SUCCESS",
      tabId,
    });
  }, []);
  const sendHumanHint = useCallback(async (tabId: number, hint: string) => {
    return sendToWorker<{
      ok?: boolean;
      error?: string;
      result?: AgentRunResult;
    }>({
      type: "WEBGPT_PROVIDE_HINT",
      tabId,
      hint,
    });
  }, []);

  return {
    startRun,
    stopRun,
    acceptSuccess,
    sendHumanHint,
  };
}
