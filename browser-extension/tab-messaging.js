const RESTRICTED_WEBSTORE_HOSTS = new Set([
  "chromewebstore.google.com",
  "microsoftedge.microsoft.com",
]);

const MAX_PENDING_PER_TAB = 20;

export function isMessageableTabUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (RESTRICTED_WEBSTORE_HOSTS.has(host)) return false;
  if (host === "chrome.google.com" && parsed.pathname.toLowerCase().startsWith("/webstore")) {
    return false;
  }
  return true;
}

export function isReceivingEndMissingError(error) {
  const message = error instanceof Error ? error.message : String(error || "");
  return /Receiving end does not exist|Could not establish connection|The message port closed before a response was received/i.test(message);
}

export function isMissingTabError(error) {
  const message = error instanceof Error ? error.message : String(error || "");
  return /No tab with id|Tabs cannot be edited right now/i.test(message);
}

export function shouldCollectOnTabUpdate(changeInfo, tab) {
  const url = tab?.url || changeInfo?.url || "";
  if (!isMessageableTabUrl(url)) return false;
  if (changeInfo?.status === "complete") return true;
  // SPA navigation (e.g., Instagram history.pushState) fires changeInfo.url while tab.status is already "complete".
  if (Boolean(changeInfo?.url) && tab?.status === "complete") return true;
  return false;
}

function sameOriginOrUrl(expectedUrl, currentUrl) {
  if (!expectedUrl || !currentUrl) return true;
  if (expectedUrl === currentUrl) return true;
  try {
    const left = new URL(expectedUrl);
    const right = new URL(currentUrl);
    return left.origin === right.origin && left.pathname === right.pathname;
  } catch {
    return false;
  }
}

export function createTabMessageBroker({
  tabsApi,
  retryDelayMs = 250,
  maxRetries = 2,
  pendingTtlMs = 15_000,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const tabUrls = new Map();
  const pendingMessages = new Map();
  const retryTimers = new Map();

  function cancelTabTimers(tabId, prefix = "") {
    for (const [key, timerId] of retryTimers.entries()) {
      if (key.startsWith(`${tabId}:${prefix}`)) {
        clearTimer(timerId);
        retryTimers.delete(key);
      }
    }
  }

  function clearTabState(tabId) {
    if (!Number.isInteger(tabId) || tabId < 0) return;
    cancelTabTimers(tabId);
    tabUrls.delete(tabId);
    pendingMessages.delete(tabId);
  }

  function pruneExpiredPending(tabId) {
    const entries = pendingMessages.get(tabId);
    if (!entries?.length) return [];
    const cutoff = now() - pendingTtlMs;
    const active = entries.filter((entry) => entry.queuedAt >= cutoff);
    if (active.length) pendingMessages.set(tabId, active);
    else pendingMessages.delete(tabId);
    return active;
  }

  function queuePendingMessage(tabId, message, expectedUrl) {
    const entries = pruneExpiredPending(tabId);
    const dedupeKey = `${message?.type || ""}:${message?.url || ""}`;
    const filtered = entries.filter((entry) => entry.dedupeKey !== dedupeKey);
    filtered.push({
      dedupeKey,
      message,
      expectedUrl: expectedUrl || tabUrls.get(tabId) || "",
      queuedAt: now(),
    });
    pendingMessages.set(tabId, filtered.slice(-MAX_PENDING_PER_TAB));
  }

  async function resolveTabUrl(tabId, knownUrl) {
    if (knownUrl) return knownUrl;
    if (tabUrls.has(tabId)) return tabUrls.get(tabId);
    if (!tabsApi?.get) return "";
    try {
      const tab = await tabsApi.get(tabId);
      if (!tab || tab.discarded) return "";
      if (tab.url) tabUrls.set(tabId, tab.url);
      return tab.url || "";
    } catch {
      clearTabState(tabId);
      return "";
    }
  }

  async function sendToTab(tabId, message, options = {}) {
    if (!Number.isInteger(tabId) || tabId < 0 || !tabsApi?.sendMessage) {
      return { delivered: false, reason: "invalid-tab" };
    }
    const {
      tabUrl = "",
      expectedUrl = tabUrl,
      queueOnUnavailable = false,
      retryOnMissingReceiver = false,
      attempt = 0,
    } = options;

    const currentUrl = await resolveTabUrl(tabId, tabUrl);
    if (!isMessageableTabUrl(currentUrl)) {
      return { delivered: false, reason: "ineligible-url" };
    }
    tabUrls.set(tabId, currentUrl);
    if (expectedUrl && !sameOriginOrUrl(expectedUrl, currentUrl)) {
      return { delivered: false, reason: "stale-url" };
    }

    try {
      await tabsApi.sendMessage(tabId, message, { frameId: 0 });
      return { delivered: true, reason: "ok" };
    } catch (error) {
      if (isMissingTabError(error)) {
        clearTabState(tabId);
        return { delivered: false, reason: "tab-missing" };
      }
      if (isReceivingEndMissingError(error)) {
        if (queueOnUnavailable) {
          queuePendingMessage(tabId, message, expectedUrl || currentUrl);
        }
        if (retryOnMissingReceiver && attempt < maxRetries) {
          const timerKey = `${tabId}:${message?.type || ""}:${message?.url || ""}`;
          const existing = retryTimers.get(timerKey);
          if (existing !== undefined) clearTimer(existing);
          const delay = retryDelayMs * (attempt + 1);
          const timerId = setTimer(() => {
            retryTimers.delete(timerKey);
            void (async () => {
              let latestUrl = tabUrls.get(tabId) || "";
              if (tabsApi.get) {
                try {
                  const tab = await tabsApi.get(tabId);
                  if (!tab || tab.discarded || !isMessageableTabUrl(tab.url)) return;
                  latestUrl = tab.url;
                  tabUrls.set(tabId, latestUrl);
                } catch {
                  clearTabState(tabId);
                  return;
                }
              }
              if (expectedUrl && !sameOriginOrUrl(expectedUrl, latestUrl)) return;
              await sendToTab(tabId, message, {
                tabUrl: latestUrl,
                expectedUrl: expectedUrl || latestUrl,
                queueOnUnavailable,
                retryOnMissingReceiver,
                attempt: attempt + 1,
              });
            })();
          }, delay);
          retryTimers.set(timerKey, timerId);
        }
        return { delivered: false, reason: "receiving-end-missing", queued: queueOnUnavailable };
      }
      return { delivered: false, reason: "send-error", error };
    }
  }

  async function handleTabUpdated(tabId, changeInfo = {}, tab = null) {
    if (!Number.isInteger(tabId) || tabId < 0) return { delivered: false, reason: "invalid-tab" };
    const nextUrl = tab?.url || changeInfo?.url || "";
    const previousUrl = tabUrls.get(tabId) || "";
    if (nextUrl) tabUrls.set(tabId, nextUrl);

    if (changeInfo.status === "loading" || changeInfo.url || (nextUrl && previousUrl && !sameOriginOrUrl(previousUrl, nextUrl))) {
      cancelTabTimers(tabId, "fluxnet:collect");
      const entries = pruneExpiredPending(tabId);
      const retained = nextUrl
        ? entries.filter((entry) => sameOriginOrUrl(entry.expectedUrl, nextUrl))
        : [];
      if (retained.length) pendingMessages.set(tabId, retained);
      else pendingMessages.delete(tabId);
    }

    if (!shouldCollectOnTabUpdate(changeInfo, tab)) {
      return { delivered: false, reason: "deferred-until-ready" };
    }

    return sendToTab(tabId, { type: "fluxnet:collect" }, {
      tabUrl: nextUrl,
      expectedUrl: nextUrl,
      retryOnMissingReceiver: true,
    });
  }

  async function handleTabActivated(tabId) {
    if (!Number.isInteger(tabId) || tabId < 0 || !tabsApi?.get) {
      return { delivered: false, reason: "invalid-tab" };
    }
    try {
      const tab = await tabsApi.get(tabId);
      if (!tab || tab.discarded || tab.status !== "complete" || !isMessageableTabUrl(tab.url)) {
        return { delivered: false, reason: "ineligible-tab" };
      }
      tabUrls.set(tabId, tab.url);
      return sendToTab(tabId, { type: "fluxnet:collect" }, {
        tabUrl: tab.url,
        expectedUrl: tab.url,
        retryOnMissingReceiver: false,
      });
    } catch {
      clearTabState(tabId);
      return { delivered: false, reason: "tab-missing" };
    }
  }

  async function handleContentReady(tabId, tabUrl = "") {
    if (!Number.isInteger(tabId) || tabId < 0) return { replayed: 0 };
    const currentUrl = tabUrl || await resolveTabUrl(tabId, "");
    if (!isMessageableTabUrl(currentUrl)) return { replayed: 0 };
    tabUrls.set(tabId, currentUrl);
    cancelTabTimers(tabId);

    const entries = pruneExpiredPending(tabId);
    pendingMessages.delete(tabId);
    let replayed = 0;
    for (const entry of entries) {
      if (entry.expectedUrl && !sameOriginOrUrl(entry.expectedUrl, currentUrl)) continue;
      const result = await sendToTab(tabId, entry.message, {
        tabUrl: currentUrl,
        expectedUrl: currentUrl,
        queueOnUnavailable: false,
        retryOnMissingReceiver: false,
      });
      if (result.delivered) replayed += 1;
    }
    return { replayed };
  }

  function handleTabRemoved(tabId) {
    clearTabState(tabId);
  }

  function handleTabReplaced(addedTabId, removedTabId) {
    clearTabState(removedTabId);
    if (Number.isInteger(addedTabId) && addedTabId >= 0) {
      cancelTabTimers(addedTabId);
    }
  }

  function pendingCount(tabId) {
    return pruneExpiredPending(tabId).length;
  }

  return {
    sendToTab,
    handleTabUpdated,
    handleTabActivated,
    handleContentReady,
    handleTabRemoved,
    handleTabReplaced,
    clearTabState,
    pendingCount,
  };
}
