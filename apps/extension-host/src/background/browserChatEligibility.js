export function canStartCodexBrowserChat({
  codexBrowserAvailable, surface, isTemplate, artifactFileName, inputValues, attachments, profileAttachments,
}) {
  return Boolean(codexBrowserAvailable) && surface === "browser_dom" &&
    !isTemplate && !artifactFileName && !Object.keys(inputValues || {}).length &&
    !attachments?.length && !profileAttachments?.length;
}
