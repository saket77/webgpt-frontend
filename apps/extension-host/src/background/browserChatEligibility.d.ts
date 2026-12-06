export function canStartCodexBrowserChat(request: {
  codexBrowserAvailable: boolean;
  surface?: string;
  isTemplate?: boolean;
  artifactFileName?: string | null;
  inputValues?: Record<string, unknown>;
  attachments?: readonly unknown[];
  profileAttachments?: readonly unknown[];
}): boolean;
