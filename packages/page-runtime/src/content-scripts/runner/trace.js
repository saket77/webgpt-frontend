(function () {
  const ns = (globalThis.WebGPTRunnerModules =
    globalThis.WebGPTRunnerModules || {});

  function buildResolvedControlTrace(
    actionType,
    action,
    control,
    resolved,
  ) {
    return {
      actionType,
      targetId: action.targetId,
      strategyUsed: resolved.strategyUsed,
      strategiesTried: resolved.strategiesTried,
      controlSnapshot: control,
    };
  }

  function buildScrollTrace({
    action,
    scrollableContainer = null,
    control = null,
    resolved = null,
    targetEl = null,
    source = "",
  }) {
    const base = {
      actionType: "scroll",
      targetId: action.targetId || "",
      strategyUsed: resolved?.strategyUsed || source || "",
      strategiesTried: resolved?.strategiesTried || [],
      controlSnapshot: control || null,
      scrollableContainerSnapshot: scrollableContainer || null,
      scrollTargetSource: source || "",
    };

    if (scrollableContainer) {
      return {
        ...base,
        strategyUsed: resolved?.strategyUsed || "explicit-scrollable-container",
        strategiesTried: resolved?.strategiesTried || [
          "explicit-scrollable-container",
        ],
      };
    }

    if (control) {
      return {
        ...base,
        strategyUsed: resolved?.strategyUsed || "control-scroll-ancestor",
        strategiesTried: resolved?.strategiesTried || [
          "control-scroll-ancestor",
        ],
      };
    }

    if (targetEl) {
      return {
        ...base,
        strategyUsed: source || "inferred-scroll-container",
        strategiesTried: [
          source || "inferred-scroll-container",
          "window-scroll-fallback",
        ],
      };
    }

    return {
      ...base,
      strategyUsed: source || "window-scroll-fallback",
      strategiesTried: ["window-scroll-fallback"],
    };
  }

  function buildExtractTrace({ action, extractionBatch }) {
    const controlSnapshots = Array.isArray(extractionBatch?.controlSnapshots)
      ? extractionBatch.controlSnapshots.filter(Boolean)
      : [];
    const scrollableContainerSnapshot =
      extractionBatch?.scrollableContainerSnapshot || null;

    return {
      actionType: "extract",
      frameId: Number.isInteger(action?.frameId) ? action.frameId : 0,
      targetId: action?.targetId || "",
      context:
        action?.context && typeof action.context === "object"
          ? { ...action.context }
          : null,
      controlIds: Array.isArray(action?.controlIds) ? [...action.controlIds] : [],
      strategyUsed:
        extractionBatch?.strategyUsed || "scrollable-container-visible-items",
      strategiesTried: extractionBatch?.strategiesTried || [
        "scrollable-container-visible-items",
      ],
      controlSnapshot: controlSnapshots[0] || null,
      controlSnapshots,
      scrollableContainerSnapshot,
      extractedCount: Number(extractionBatch?.extractedCount || 0),
    };
  }

  function buildGotoTrace({ action }) {
    return {
      actionType: "goto",
      targetId: action?.targetId || "",
      url: String(action?.url || ""),
      strategyUsed: "direct-navigation",
      strategiesTried: ["direct-navigation"],
      controlSnapshot: null,
    };
  }

  ns.trace = {
    buildResolvedControlTrace,
    buildScrollTrace,
    buildExtractTrace,
    buildGotoTrace,
  };
})();
