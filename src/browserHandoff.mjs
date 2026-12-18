const MAX_REMEMBERED_HANDOFF_IDS = 500;

export function createBrowserHandoffRunner() {
  const inFlightUrls = new Set();
  const handledUrls = new Set();
  const inFlightHandoffIds = new Set();
  const handledHandoffIds = new Set();

  return async function run(target, handoff, explicitHandoffId) {
    const isObjectTarget = target !== null && typeof target === "object";
    const url = isObjectTarget ? String(target.url || "") : String(target || "");
    const handoffId = typeof explicitHandoffId === "string" && explicitHandoffId.trim()
      ? explicitHandoffId.trim()
      : (isObjectTarget && typeof target.handoffId === "string" && target.handoffId.trim()
        ? target.handoffId.trim()
        : "");

    if (handoffId) {
      if (inFlightHandoffIds.has(handoffId) || handledHandoffIds.has(handoffId) || (url && inFlightUrls.has(url))) {
        return undefined;
      }
      inFlightHandoffIds.add(handoffId);
      if (url) inFlightUrls.add(url);
      try {
        const result = await handoff();
        if (result === true) {
          handledHandoffIds.add(handoffId);
          if (handledHandoffIds.size > MAX_REMEMBERED_HANDOFF_IDS) {
            handledHandoffIds.delete(handledHandoffIds.values().next().value);
          }
        }
        return result;
      } finally {
        inFlightHandoffIds.delete(handoffId);
        if (url) inFlightUrls.delete(url);
      }
    }

    if (inFlightUrls.has(url) || handledUrls.has(url)) return undefined;
    inFlightUrls.add(url);
    try {
      const result = await handoff();
      if (result === true) handledUrls.add(url);
      return result;
    } finally {
      inFlightUrls.delete(url);
    }
  };
}

export async function openUserInitiatedBrowserDownloadDialog(activateWindow, openDialog) {
  await activateWindow();
  return openDialog();
}
