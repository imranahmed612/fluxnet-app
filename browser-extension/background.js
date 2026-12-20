import {
  DEFAULT_SETTINGS,
  appendProcessedDownloadId,
  browserMediaIdentity,
  classifyMediaUrl,
  createDownloadResource,
  createNativeMessage,
  createVideoDownloadFilename,
  deduplicateResources,
  downloadPromptDecision,
  downloadResourceIdentity,
  hasPendingDownloadPrompt,
  isEligibleDownload,
  isInstagramAudioOnlyUrl,
  isInstagramVideoOnlyUrl,
  isPartialMediaResponse,
  isExcludedDomain,
  normalizeSettings,
  parseDashManifest,
  parseHlsManifest,
  reconnectDelayMinutes,
  takeUserDownloadIntent,
  validateDownloadMessage,
  validateMediaMessage,
  validateUnsupportedMessage,
} from "./media.js";
import { createTabMessageBroker, isMessageableTabUrl } from "./tab-messaging.js";

const RESOURCE_LIMIT = 100;
const MAX_PENDING_PROMPTS = 5;
const FAST_RETRY_INTERVAL_MS = 5_000;
const FAST_RETRY_WINDOW_MS = 120_000;
const HEARTBEAT_INTERVAL_MINUTES = 0.5;
const RECONNECT_ALARM = "fluxnet-native-reconnect";
const HEALTH_ALARM = "fluxnet-native-health-check";
const DEV_RELOAD_ALARM = "fluxnet-dev-auto-reload";
const DEV_RELOAD_POLL_MS = 20_000;
let inFlightConnectPromise = null;
let fastRetryTimer = null;
let fastRetryUntilMs = 0;
let cachedDevBuildMeta = null;
let devReloadTimer = null;
const processingMedia = new Map();
const partialMediaResponses = new Set();
const videoOnlyMediaResponses = new Set();
const processingDownloadKeys = new Set();
const inFlightHandoffIds = new Set();
const processedHandoffIds = new Set();
const MAX_HANDOFF_IDS = 500;
const recentFluxnetDownloadUrls = new Map();
const FLUXNET_DOWNLOAD_SUPPRESS_TTL_MS = 15_000;
const recentPreDiscoverUrls = new Map();
const PRE_DISCOVER_TTL_MS = 240_000;

export function recordFluxnetDownloadUrl(rawUrl, now = Date.now()) {
  if (typeof rawUrl !== "string" || !rawUrl) return;
  for (const [key, ts] of recentFluxnetDownloadUrls) {
    if (now - ts > FLUXNET_DOWNLOAD_SUPPRESS_TTL_MS) recentFluxnetDownloadUrls.delete(key);
  }
  recentFluxnetDownloadUrls.set(rawUrl, now);
}

export function isRecentFluxnetDownloadUrl(rawUrl, now = Date.now()) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  const ts = recentFluxnetDownloadUrls.get(rawUrl);
  if (!ts) return false;
  if (now - ts > FLUXNET_DOWNLOAD_SUPPRESS_TTL_MS) {
    recentFluxnetDownloadUrls.delete(rawUrl);
    return false;
  }
  return true;
}

export async function cancelDuplicateBrowserDownload(downloadId, downloadsApi = chrome.downloads) {
  if (!Number.isInteger(downloadId) || downloadId < 0 || !downloadsApi) return false;
  try {
    if (typeof downloadsApi.cancel === "function") {
      await downloadsApi.cancel(downloadId);
    }
    if (typeof downloadsApi.erase === "function") {
      await downloadsApi.erase({ id: downloadId });
    }
    return true;
  } catch {
    return false;
  }
}

let detectedResourcesQueue = Promise.resolve();
let useBrowserLoginForDownloads = false;
let preferredQualitySetting = null;

export async function exportSiteCookiesIfEnabled(targetUrl, loginEnabled, cookiesApi = chrome.cookies) {
  if (loginEnabled !== true || !cookiesApi || typeof cookiesApi.getAll !== "function") {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(String(targetUrl || ""));
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    return null;
  }
  try {
    // Strictly per-site scope: only cookies matching the clicked page URL.
    const rawCookies = await cookiesApi.getAll({ url: parsed.href });
    if (!Array.isArray(rawCookies) || rawCookies.length === 0) {
      return null;
    }
    const mapped = rawCookies
      .filter((c) => c && typeof c.name === "string" && c.name.length > 0 && typeof c.value === "string")
      .slice(0, 512)
      .map((c) => ({
        domain: String(c.domain || parsed.hostname),
        includeSubdomains: c.hostOnly === false,
        path: typeof c.path === "string" && c.path.startsWith("/") ? c.path : "/",
        secure: Boolean(c.secure),
        expirationDate: Number.isFinite(c.expirationDate) && c.expirationDate > 0
          ? Math.floor(c.expirationDate)
          : 0,
        name: c.name,
        value: c.value,
      }));
    return mapped.length > 0 ? mapped : null;
  } catch {
    return null;
  }
}

export function updateDetectedResources(updater) {
  const task = detectedResourcesQueue.then(async () => {
    const { detectedResources = [] } = await chrome.storage.local.get("detectedResources");
    const current = Array.isArray(detectedResources) ? detectedResources : [];
    const outcome = await updater(current);
    const nextResources = Array.isArray(outcome)
      ? outcome
      : (outcome && Array.isArray(outcome.resources) ? outcome.resources : null);
    const changed = Array.isArray(outcome)
      ? true
      : Boolean(outcome?.changed && nextResources);
    if (changed && nextResources) {
      await chrome.storage.local.set({ detectedResources: nextResources });
      if (typeof outcome?.afterCommit === "function") {
        await outcome.afterCommit(nextResources);
      }
    }
    return outcome && !Array.isArray(outcome) && "result" in outcome
      ? outcome.result
      : (nextResources ?? current);
  });
  detectedResourcesQueue = task.then(() => undefined, () => undefined);
  return task;
}

async function readDetectedResources() {
  await detectedResourcesQueue;
  const { detectedResources = [] } = await chrome.storage.local.get("detectedResources");
  return Array.isArray(detectedResources) ? detectedResources : [];
}

function isConfirmedVideoOnlyDashUrl(rawUrl, explicitTrackKind = "") {
  if (explicitTrackKind === "video-only") return true;
  return isInstagramVideoOnlyUrl(rawUrl);
}

function isInstagramCdnHostname(hostname) {
  const normalized = String(hostname || "").toLowerCase();
  return normalized === "cdninstagram.com"
    || normalized.endsWith(".cdninstagram.com")
    || normalized === "fbcdn.net"
    || normalized.endsWith(".fbcdn.net");
}

function parseInstagramCanonicalIdentity(rawUrl, mediaType) {
  if (typeof rawUrl !== "string" || !rawUrl || typeof mediaType !== "string" || !mediaType) return null;
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!isInstagramCdnHostname(parsedUrl.hostname)) return null;
  const identity = browserMediaIdentity({ url: rawUrl, mediaType });
  if (!identity) return null;
  const parts = identity.split("\n");
  if (parts.length !== 3) return null;
  const assetId = parts[2].trim();
  if (!assetId) return null;
  return {
    identity,
    origin: parsedUrl.origin,
    pathname: parsedUrl.pathname,
    assetId,
  };
}

export function resolveRegisteredTabVideoResource(detectedResources, message, tabId, videoOnlyKeys = videoOnlyMediaResponses) {
  const list = Array.isArray(detectedResources) ? detectedResources : [];
  const exact = list.find((item) => item.tabId === tabId && item.url === message?.url);
  if (exact) {
    return { resource: exact, matchedByRotation: false };
  }
  const target = parseInstagramCanonicalIdentity(message?.url, message?.format);
  if (!target) {
    return { resource: null, matchedByRotation: false };
  }
  const hasConflictingVideoOnly = list.some((item) => {
    if (item.tabId !== tabId) return false;
    if (item.videoOnly !== true && !isConfirmedVideoOnlyDashUrl(item.url)) return false;
    const itemCanonical = parseInstagramCanonicalIdentity(item.url, message.format);
    return Boolean(itemCanonical && itemCanonical.identity === target.identity);
  });
  if (hasConflictingVideoOnly) {
    return { resource: null, matchedByRotation: false, blockedVideoOnly: true };
  }
  const candidates = list.filter((item) => {
    if (item.tabId !== tabId) return false;
    if (item.downloadable !== true || item.videoOnly === true) return false;
    if (item.mediaType !== message.format) return false;
    if (isInstagramAudioOnlyUrl(item.url) || isConfirmedVideoOnlyDashUrl(item.url)) return false;
    if (videoOnlyKeys?.has(partialMediaResponseKey(tabId, item.url))) return false;
    const candidateCanonical = parseInstagramCanonicalIdentity(item.url, item.mediaType);
    if (!candidateCanonical) return false;
    return candidateCanonical.origin === target.origin
      && candidateCanonical.pathname === target.pathname
      && candidateCanonical.assetId === target.assetId
      && candidateCanonical.identity === target.identity;
  });
  if (candidates.length !== 1) {
    return { resource: null, matchedByRotation: false, ambiguous: candidates.length > 1 };
  }
  return { resource: candidates[0], matchedByRotation: true, canonicalIdentity: target.identity };
}

export async function markTabResourceVideoOnly(tabId, rawUrl) {
  if (!Number.isInteger(tabId) || tabId < 0 || typeof rawUrl !== "string" || !rawUrl) return false;
  const classified = classifyMediaUrl(rawUrl, "video/mp4", true);
  if (!classified) return false;
  const key = partialMediaResponseKey(tabId, classified.url);
  videoOnlyMediaResponses.add(key);
  if (videoOnlyMediaResponses.size > 2_000) {
    videoOnlyMediaResponses.delete(videoOnlyMediaResponses.values().next().value);
  }
  const targetIdentity = browserMediaIdentity({ url: classified.url, mediaType: "mp4" });
  return updateDetectedResources((detectedResources) => {
    let changed = false;
    const updated = detectedResources.map((item) => {
      const itemIdentity = browserMediaIdentity({ ...item, mediaType: item.videoOnly ? "mp4" : item.mediaType });
      if (item.tabId === tabId && itemIdentity === targetIdentity && (item.downloadable !== false || item.videoOnly !== true)) {
        changed = true;
        return {
          ...item,
          mediaType: "unsupported-video",
          downloadable: false,
          videoOnly: true,
          manifestStatus: "Instagram supplied a video-only DASH stream without audio; complete video download is unavailable.",
        };
      }
      return item;
    });
    if (!changed) {
      return { changed: false, resources: detectedResources, result: false };
    }
    const deduped = deduplicateResources(updated).slice(0, RESOURCE_LIMIT);
    return {
      changed: true,
      resources: deduped,
      result: true,
      afterCommit: async () => {
        void chrome.runtime.sendMessage({ type: "fluxnet:resource-updated" }).catch(() => {});
      },
    };
  });
}
const FLUXNET_BG_BUILD_ID = "phase-a1-diag-v3";
const tabMessenger = createTabMessageBroker({ tabsApi: chrome.tabs });
const MAX_DIAG_EVENTS = 60;
let diagWriteQueue = Promise.resolve();

function recordBgDiag(context, event, payload = {}) {
  try {
    console.warn(`[FluxNet-Diag][${context}]`, event, payload);
  } catch {
    // ignore
  }
  diagWriteQueue = diagWriteQueue.then(async () => {
    const { fluxnetDiagnostics = {} } = await chrome.storage.local.get("fluxnetDiagnostics");
    const events = Array.isArray(fluxnetDiagnostics.events) ? fluxnetDiagnostics.events : [];
    events.push({ at: Date.now(), context, event, payload });
    const next = {
      build: FLUXNET_BG_BUILD_ID,
      backgroundStarted: true,
      contentStarted: fluxnetDiagnostics.contentStarted === true || (context === "content" && event === "content-start"),
      bridgeStarted: fluxnetDiagnostics.bridgeStarted === true || event === "mse-bridge-ready" || event === "mse-video-source",
      updatedAt: Date.now(),
      events: events.slice(-MAX_DIAG_EVENTS),
    };
    await chrome.storage.local.set({ fluxnetDiagnostics: next });
  }).catch(() => {});
}

recordBgDiag("BG", "background-start", { build: FLUXNET_BG_BUILD_ID });
let promptCreationQueue = Promise.resolve();
let userDownloadIntentQueue = Promise.resolve();
let downloadIdClaimQueue = Promise.resolve();

function partialMediaResponseKey(tabId, url) {
  return `${tabId}:${browserMediaIdentity({ url, mediaType: "mp4" }) || url}`;
}

function enqueueDownloadIntent(operation) {
  const task = userDownloadIntentQueue.then(operation);
  userDownloadIntentQueue = task.catch((error) => console.error("FluxNet user-download intent processing failed:", error));
  return task;
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return normalizeSettings(settings ?? DEFAULT_SETTINGS);
}

const NATIVE_MESSAGE_TIMEOUT_MS = 5000;
const NATIVE_RECONNECT_RETRY_DELAY_MS = 150;
const NO_APP_RESPONSE_ERROR = "FluxNet did not respond — is the app running? Click to retry";

function sendNativeMessageOnce(message, timeoutMs = NATIVE_MESSAGE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void chrome.storage.local.set({ fluxnetConnected: false });
      void scheduleReconnect();
      const err = new Error(NO_APP_RESPONSE_ERROR);
      err.transientConnectionError = true;
      reject(err);
    }, timeoutMs);

    chrome.runtime.sendNativeMessage("com.fluxnet.browser", message, (response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (chrome.runtime.lastError) {
        void chrome.storage.local.set({ fluxnetConnected: false });
        void scheduleReconnect();
        const err = new Error(chrome.runtime.lastError.message || NO_APP_RESPONSE_ERROR);
        err.transientConnectionError = true;
        reject(err);
      } else if (!response?.ok) {
        void chrome.storage.local.set({ fluxnetConnected: false });
        const rawMessage = response?.message || "FluxNet rejected the message.";
        const err = new Error(rawMessage);
        if (/not available|pipe|timed out|did not respond/i.test(rawMessage)) {
          err.transientConnectionError = true;
        }
        reject(err);
      } else if (message?.action === "sendDownload" && response.handoffAck === false) {
        void chrome.storage.local.set({ fluxnetConnected: false });
        const err = new Error(NO_APP_RESPONSE_ERROR);
        err.transientConnectionError = true;
        reject(err);
      } else {
        if (typeof response.useBrowserLogin === "boolean") {
          useBrowserLoginForDownloads = response.useBrowserLogin;
        }
        const nextPreferredQuality = typeof response.preferredQuality === "string" && response.preferredQuality.trim()
          ? response.preferredQuality.trim().toLowerCase()
          : null;
        preferredQualitySetting = nextPreferredQuality;
        void chrome.storage.local.set({
          fluxnetConnected: true,
          reconnectAttempt: 0,
          fluxnetPreferredQuality: nextPreferredQuality,
        });
        clearFastRetryTimer();
        void chrome.alarms.clear(RECONNECT_ALARM);
        void chrome.alarms.create(HEALTH_ALARM, { delayInMinutes: HEARTBEAT_INTERVAL_MINUTES });
        resolve(response);
      }
    });
  });
}

async function sendNativeMessage(message, { timeoutMs = NATIVE_MESSAGE_TIMEOUT_MS, allowReconnectRetry = true } = {}) {
  try {
    return await sendNativeMessageOnce(message, timeoutMs);
  } catch (error) {
    if (allowReconnectRetry && error?.transientConnectionError) {
      await new Promise((resolve) => setTimeout(resolve, NATIVE_RECONNECT_RETRY_DELAY_MS));
      try {
        return await sendNativeMessageOnce(message, timeoutMs);
      } catch (retryError) {
        if (retryError?.transientConnectionError) {
          throw new Error(NO_APP_RESPONSE_ERROR);
        }
        throw retryError;
      }
    }
    if (error?.transientConnectionError) {
      throw new Error(NO_APP_RESPONSE_ERROR);
    }
    throw error;
  }
}

function clearFastRetryTimer() {
  if (fastRetryTimer !== null) {
    clearTimeout(fastRetryTimer);
    fastRetryTimer = null;
  }
}

export async function scheduleReconnect({ now = Date.now(), fastIntervalMs = FAST_RETRY_INTERVAL_MS } = {}) {
  const { reconnectAttempt = 0 } = await chrome.storage.local.get("reconnectAttempt");
  const nextAttempt = reconnectAttempt + 1;
  await chrome.storage.local.set({ reconnectAttempt: nextAttempt });
  // Always keep a 30s chrome.alarms backstop alive so an idle MV3 service worker wakes up
  // and reconnects automatically even if the desktop app starts hours later.
  await chrome.alarms.create(RECONNECT_ALARM, {
    delayInMinutes: HEARTBEAT_INTERVAL_MINUTES,
  });
  // During the first 2 minutes after load/disconnect, also retry every 5s while the worker is awake.
  if (now < fastRetryUntilMs && fastRetryTimer === null) {
    fastRetryTimer = setTimeout(() => {
      fastRetryTimer = null;
      void connectToFluxNet();
    }, fastIntervalMs);
  }
}

export function connectToFluxNet({ resetFastWindow = false } = {}) {
  if (resetFastWindow) {
    fastRetryUntilMs = Date.now() + FAST_RETRY_WINDOW_MS;
    clearFastRetryTimer();
  }
  if (inFlightConnectPromise) {
    return inFlightConnectPromise;
  }
  inFlightConnectPromise = (async () => {
    try {
      await sendNativeMessage({ action: "ping" });
      clearFastRetryTimer();
      await chrome.storage.local.set({ fluxnetConnected: true, reconnectAttempt: 0 });
      return true;
    } catch (error) {
      console.debug("FluxNet Native Messaging is not available yet:", error);
      await chrome.storage.local.set({ fluxnetConnected: false });
      if (fastRetryUntilMs === 0) {
        fastRetryUntilMs = Date.now() + FAST_RETRY_WINDOW_MS;
      }
      await scheduleReconnect();
      return false;
    } finally {
      inFlightConnectPromise = null;
      await chrome.alarms.create(HEALTH_ALARM, { delayInMinutes: HEARTBEAT_INTERVAL_MINUTES });
    }
  })();
  return inFlightConnectPromise;
}

async function loadDevBuildMeta(fetchFn = globalThis.fetch, chromeApi = chrome) {
  if (cachedDevBuildMeta !== null) return cachedDevBuildMeta;
  if (typeof fetchFn !== "function" || !chromeApi?.runtime?.getURL) {
    cachedDevBuildMeta = { dev: false, hash: null, pollUrl: null };
    return cachedDevBuildMeta;
  }
  try {
    const resp = await fetchFn(chromeApi.runtime.getURL("dev-build-meta.json"), { cache: "no-store" });
    if (!resp?.ok) throw new Error("no dev meta");
    const parsed = await resp.json();
    cachedDevBuildMeta = {
      dev: parsed?.dev === true,
      hash: typeof parsed?.hash === "string" ? parsed.hash : null,
      pollUrl: typeof parsed?.pollUrl === "string" ? parsed.pollUrl : null,
    };
  } catch {
    cachedDevBuildMeta = { dev: false, hash: null, pollUrl: null };
  }
  return cachedDevBuildMeta;
}

export async function checkDevAutoReload({
  fetchFn = globalThis.fetch,
  chromeApi = chrome,
  currentMeta = null,
  activeDownloadCount = null,
} = {}) {
  const meta = currentMeta ?? await loadDevBuildMeta(fetchFn, chromeApi);
  if (!meta?.dev || !meta?.hash || !meta?.pollUrl) {
    return { reloaded: false, reason: "release-or-disabled" };
  }
  const activeCount = activeDownloadCount !== null ? activeDownloadCount : inFlightHandoffIds.size;
  if (activeCount > 0) {
    return { reloaded: false, reason: "active-download" };
  }
  if (typeof fetchFn !== "function") {
    return { reloaded: false, reason: "no-fetch" };
  }
  let remote;
  try {
    const resp = await fetchFn(meta.pollUrl, { cache: "no-store" });
    if (!resp?.ok) return { reloaded: false, reason: "unreachable" };
    remote = await resp.json();
  } catch {
    return { reloaded: false, reason: "unreachable" };
  }
  const nextHash = typeof remote?.hash === "string" ? remote.hash : "";
  if (!nextHash || nextHash === meta.hash) {
    return { reloaded: false, reason: "unchanged" };
  }
  // Prevent reload loops if the reloaded bundle still reports the old hash for any reason
  try {
    const stored = await chromeApi.storage.local.get("lastAutoReloadedHash");
    if (stored?.lastAutoReloadedHash === nextHash) {
      return { reloaded: false, reason: "already-reloaded-hash" };
    }
    await chromeApi.storage.local.set({ lastAutoReloadedHash: nextHash });
  } catch {
    // ignore storage errors
  }
  if (typeof chromeApi?.runtime?.reload === "function") {
    chromeApi.runtime.reload();
    return { reloaded: true, nextHash };
  }
  return { reloaded: false, reason: "no-reload-api" };
}

function startDevAutoReloadPolling() {
  void loadDevBuildMeta().then((meta) => {
    if (!meta?.dev || !meta?.pollUrl) return;
    if (devReloadTimer === null && typeof setInterval === "function") {
      devReloadTimer = setInterval(() => {
        void checkDevAutoReload();
      }, DEV_RELOAD_POLL_MS);
    }
    void chrome.alarms.create(DEV_RELOAD_ALARM, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) void connectToFluxNet();
  if (alarm.name === HEALTH_ALARM) void connectToFluxNet();
  if (alarm.name === DEV_RELOAD_ALARM) void checkDevAutoReload();
});
export function isInjectableTabUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === "chromewebstore.google.com"
    || (host === "chrome.google.com" && parsed.pathname.startsWith("/webstore"))
    || (host === "microsoftedge.microsoft.com" && parsed.pathname.startsWith("/addons"))
  ) {
    return false;
  }
  return true;
}

export async function reinjectContentScriptsIntoOpenTabs(chromeApi = chrome) {
  if (!chromeApi?.tabs?.query || !chromeApi?.scripting?.executeScript) return 0;
  let tabs = [];
  try {
    tabs = await chromeApi.tabs.query({});
  } catch {
    return 0;
  }
  let injectedCount = 0;
  for (const tab of tabs) {
    if (!Number.isInteger(tab?.id) || tab.id < 0 || !isInjectableTabUrl(tab.url)) {
      continue;
    }
    try {
      await chromeApi.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["video-sources.js", "download-gesture.js", "content.js"],
      });
      injectedCount += 1;
    } catch {
      // Ignore per-tab injection errors (restricted pages, discarded tabs, etc.)
    }
  }
  return injectedCount;
}

chrome.runtime.onStartup.addListener(() => {
  void clearActionBadge();
  void chrome.storage.local.set({ reconnectAttempt: 0 });
  void connectToFluxNet({ resetFastWindow: true });
  startDevAutoReloadPolling();
  void reinjectContentScriptsIntoOpenTabs();
});
chrome.runtime.onInstalled.addListener(() => {
  void clearActionBadge();
  void chrome.storage.local.set({ reconnectAttempt: 0 });
  void connectToFluxNet({ resetFastWindow: true });
  startDevAutoReloadPolling();
  void reinjectContentScriptsIntoOpenTabs();
});
void clearActionBadge();
void connectToFluxNet({ resetFastWindow: true });
startDevAutoReloadPolling();

async function clearActionBadge(tabId = null) {
  try {
    await chrome.action?.setBadgeText?.({ text: "" });
    if (Number.isInteger(tabId) && tabId >= 0) {
      await chrome.action?.setBadgeText?.({ text: "", tabId });
    }
  } catch {
    // ignore badge errors on closed/restricted tabs
  }
}

export async function rememberResource(resource) {
  const remembered = await updateDetectedResources((detectedResources) => {
    if (partialMediaResponses.has(partialMediaResponseKey(resource.tabId, resource.url))) {
      return { changed: false, resources: detectedResources, result: { saved: false, isNew: false } };
    }
    const next = deduplicateResources([resource, ...detectedResources]).slice(0, RESOURCE_LIMIT);
    const identity = browserMediaIdentity(resource);
    const previous = detectedResources.find((item) => browserMediaIdentity(item) === identity);
    const isNew = !previous
      || previous.tabId !== resource.tabId
      || (resource.downloadable === true && previous.downloadable !== true)
      || Boolean(resource.hlsPlaylist && !previous.hlsPlaylist);
    return {
      changed: true,
      resources: next,
      result: { saved: true, isNew },
    };
  });
  return remembered.saved ? remembered.isNew : false;
}

async function fetchManifestDetails(resource) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(resource.url, {
      credentials: "omit",
      redirect: "follow",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`The manifest server returned HTTP ${response.status}.`);
    const finalUrl = new URL(response.url);
    if (!["http:", "https:"].includes(finalUrl.protocol)) throw new Error("The manifest redirected to an unsupported URL.");
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > 1_048_576) {
      throw new Error("The manifest is larger than the 1 MiB inspection limit.");
    }
    if (!response.body) throw new Error("The manifest response did not contain a readable body.");
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > 1_048_576) {
          await reader.cancel();
          throw new Error("The manifest is larger than the 1 MiB inspection limit.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder().decode(bytes);
    return resource.mediaType === "hls"
      ? parseHlsManifest(text, response.url)
      : parseDashManifest(text, response.url);
  } finally {
    clearTimeout(timeout);
  }
}

async function createPrompt(prompt) {
  const task = promptCreationQueue.then(() => createPromptOnce(prompt));
  promptCreationQueue = task.catch((error) => console.error("FluxNet prompt queue failed:", error));
  return task;
}

async function createPromptOnce(prompt) {
  const current = await chrome.storage.session.get("pendingPrompts");
  const prompts = current.pendingPrompts ?? {};
  if (prompts[prompt.id]
    || (prompt.kind === "download" && hasPendingDownloadPrompt(prompts, prompt.resource))) return false;
  if (Object.keys(prompts).length >= MAX_PENDING_PROMPTS) return false;
  prompts[prompt.id] = prompt;
  await chrome.storage.session.set({ pendingPrompts: prompts });
  try {
    const window = await chrome.windows.create({
      url: chrome.runtime.getURL(`prompt.html?id=${encodeURIComponent(prompt.id)}`),
      type: "popup",
      width: 500,
      height: 500,
      focused: true,
    });
    prompts[prompt.id].windowId = window.id;
    await chrome.storage.session.set({ pendingPrompts: prompts });
    return true;
  } catch (error) {
    delete prompts[prompt.id];
    await chrome.storage.session.set({ pendingPrompts: prompts });
    throw error;
  }
}

async function detectMedia(candidate, sender) {
  if (!Number.isInteger(sender.tab?.id) || sender.tab.id < 0) return false;
  const settings = await getSettings();
  if (!settings.automaticVideoDetection) return false;
  const classified = classifyMediaUrl(candidate.url, candidate.mimeType, candidate.playableVideo === true);
  if (!classified) return false;
  if (partialMediaResponses.has(partialMediaResponseKey(sender.tab.id, classified.url))) return false;
  const mediaKey = `${sender.tab.id}:${classified.url}`;
  const activeProcessing = processingMedia.get(mediaKey);
  if (activeProcessing) {
    if (candidate.fromPlayer === true) activeProcessing.playerCandidate = candidate;
    return await activeProcessing.promise;
  }
  const processing = {
    playerCandidate: candidate.fromPlayer === true ? candidate : null,
    promise: Promise.resolve(),
  };
  const task = processMediaCandidate(candidate, sender, classified, processing, settings);
  processing.promise = task;
  processingMedia.set(mediaKey, processing);
  try {
    return await task;
  } finally {
    if (processingMedia.get(mediaKey) === processing) processingMedia.delete(mediaKey);
  }
}

async function processMediaCandidate(candidate, sender, classified, processing, settings) {
  const sourceUrl = sender.tab.url || "";
  let pageDomain = "";
  try {
    pageDomain = new URL(sourceUrl).hostname.slice(0, 512);
  } catch {
    return false;
  }
  if (isExcludedDomain(pageDomain, settings.excludedDomains)) return false;
  const isVideoOnly = candidate.videoOnly === true
    || isConfirmedVideoOnlyDashUrl(classified.url, candidate.trackKind)
    || videoOnlyMediaResponses.has(partialMediaResponseKey(sender.tab.id, classified.url));
  const resource = {
    ...classified,
    ...(isVideoOnly ? {
      mediaType: "unsupported-video",
      downloadable: false,
      videoOnly: true,
      manifestStatus: "Instagram supplied a video-only DASH stream without audio; complete video download is unavailable.",
    } : {}),
    pageTitle: String(candidate.pageTitle || sender.tab.title || "").slice(0, 512),
    pageDomain,
    pageUrl: sourceUrl.slice(0, 2048),
    tabId: sender.tab.id,
    observedBytes: Number.isSafeInteger(candidate.observedBytes) && candidate.observedBytes > 0 ? candidate.observedBytes : null,
    width: Number.isInteger(candidate.width) && candidate.width > 0 ? candidate.width : null,
    height: Number.isInteger(candidate.height) && candidate.height > 0 ? candidate.height : null,
    mimeType: typeof candidate.mimeType === "string" ? candidate.mimeType.slice(0, 128) : null,
    detectedAt: Date.now(),
    fromPlayer: candidate.fromPlayer === true,
  };
  if (classified.mediaType === "hls" || classified.mediaType === "dash") {
    try {
      const manifest = await fetchManifestDetails(resource);
      resource.manifestVariants = manifest.variants;
      resource.manifestAudioTracks = manifest.audioTracks;
      resource.hlsPlaylist = manifest.playlist || null;
      resource.downloadable = classified.mediaType === "hls" && Boolean(manifest.playlist);
      const audioSummary = manifest.audioTracks.slice(0, 5)
        .map((track) => String(track.name).slice(0, 80))
        .join(", ");
      resource.manifestStatus = manifest.playlist
        ? "Finite, unencrypted HLS fMP4 playlist confirmed."
        : manifest.variants.length
        ? `Manifest parsed: ${manifest.variants.length} variant(s). ${manifest.audioTracks.length ? `Audio: ${audioSummary}${manifest.audioTracks.length > 5 ? ", and more" : ""}. ` : ""}Segment merging is unavailable.`
        : "Manifest parsed, but no video variants were reported.";
    } catch (error) {
      resource.manifestVariants = [];
      resource.manifestAudioTracks = [];
      resource.hlsPlaylist = null;
      resource.downloadable = false;
      resource.manifestStatus = `Manifest unavailable: ${error.message}`;
      console.debug("FluxNet could not inspect the video manifest:", error);
    }
  }
  if (processing.playerCandidate) {
    resource.fromPlayer = true;
    resource.width = Number.isInteger(processing.playerCandidate.width) ? processing.playerCandidate.width : resource.width;
    resource.height = Number.isInteger(processing.playerCandidate.height) ? processing.playerCandidate.height : resource.height;
  }
  if (classified.mediaType === "hls" && !resource.fromPlayer) {
    resource.downloadable = false;
    resource.hlsPlaylist = null;
    resource.manifestStatus = "The HLS playlist is not associated with a detected video player.";
  }
  if (!isVideoOnly && !classified.downloadable && !resource.downloadable && !resource.fromPlayer
    && !resource.manifestVariants?.some((variant) => variant.video === true)) return false;
  if (partialMediaResponses.has(partialMediaResponseKey(sender.tab.id, resource.url))) return false;
  if (isInstagramAudioOnlyUrl(resource.url)) return false;
  if (resource.downloadable && !validateMediaMessage(resource)) {
    throw new Error("The detected video source did not pass validation.");
  }
  if (!isVideoOnly && classified.mediaType === "unsupported-video" && !validateUnsupportedMessage(resource)) {
    throw new Error("The detected video source did not pass validation.");
  }
  const isNew = await rememberResource(resource);
  if (partialMediaResponses.has(partialMediaResponseKey(sender.tab.id, resource.url))) return false;
  if (isNew) {
    void chrome.runtime.sendMessage({ type: "fluxnet:resource-updated" }).catch((error) => {
      console.debug("FluxNet popup is not open to receive the new resource:", error);
    });
  }
  if (settings.videoOverlay) {
    void tabMessenger.sendToTab(sender.tab.id, {
      type: "fluxnet:resource-confirmed",
      url: resource.url,
      mediaType: resource.mediaType,
      mimeType: resource.mimeType,
      manifestVariants: resource.manifestVariants || [],
      manifestAudioTracks: resource.manifestAudioTracks || [],
      downloadable: resource.downloadable === true,
      videoOnly: resource.videoOnly === true,
      hlsPlaylist: resource.hlsPlaylist || null,
      manifestStatus: resource.manifestStatus || "",
    }, {
      tabUrl: sender.tab.url || "",
      expectedUrl: sender.tab.url || "",
      queueOnUnavailable: true,
      retryOnMissingReceiver: true,
    });
  }
  return true;
}

async function digestResourceKey(item) {
  const key = downloadResourceIdentity(item);
  if (!key) throw new Error("The browser download URL is invalid.");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function recordUserDownloadClick(message, sender) {
  if (message.gestureKind !== "trusted" && message.gestureKind !== "correlated") return;
  if (!Number.isInteger(sender.tab?.id) || sender.tab.id < 0) return;
  const settings = await getSettings();
  if (!settings.automaticDownloadDetection) return;
  const url = typeof message.url === "string" ? message.url : "";
  const filename = typeof message.filename === "string" ? message.filename.slice(0, 512) : "";
  const referrer = sender.tab.url || "";
  const candidate = { url, filename, referrer };
  if (!isEligibleDownload(candidate, settings)) return;
  const resource = createDownloadResource({
    ...candidate,
    tabId: sender.tab.id,
    pageTitle: sender.tab.title,
  });
  if (!resource) return;
  const { userDownloadClicks = [] } = await chrome.storage.session.get("userDownloadClicks");
  const now = Date.now();
  const recent = userDownloadClicks.filter((entry) => now - entry.at < 30_000);
  recent.push({
    url: resource.url,
    filename: resource.filename,
    gestureKind: message.gestureKind,
    pageTitle: String(sender.tab.title || resource.filename).slice(0, 512),
    pageDomain: resource.pageDomain,
    tabId: sender.tab.id,
    allowDifferentTab: message.allowNewTab === true,
    referrer,
    at: now,
  });
  await chrome.storage.session.set({ userDownloadClicks: recent.slice(-RESOURCE_LIMIT) });
}

async function consumeUserDownloadClick(item) {
  return enqueueDownloadIntent(async () => {
    const { userDownloadClicks = [] } = await chrome.storage.session.get("userDownloadClicks");
    const { intent, remaining } = takeUserDownloadIntent(item, userDownloadClicks);
    await chrome.storage.session.set({ userDownloadClicks: remaining });
    return intent;
  });
}

function claimDownloadId(downloadId) {
  const task = downloadIdClaimQueue.then(async () => {
    const { processedDownloadIds = [] } = await chrome.storage.session.get("processedDownloadIds");
    const nextIds = appendProcessedDownloadId(processedDownloadIds, downloadId);
    if (!nextIds) return false;
    await chrome.storage.session.set({ processedDownloadIds: nextIds });
    return true;
  });
  downloadIdClaimQueue = task.catch((error) => {
    console.error("Could not claim Chrome download event ID:", error);
  });
  return task;
}

async function detectBrowserDownload(item) {
  if (!await claimDownloadId(item.id)) return;
  if (isRecentFluxnetDownloadUrl(item.finalUrl) || isRecentFluxnetDownloadUrl(item.url)) {
    await cancelDuplicateBrowserDownload(item.id);
    return;
  }
  const settings = await getSettings();
  if (!settings.automaticDownloadDetection) return;
  const intent = await consumeUserDownloadClick(item);
  if (!intent) return;
  const initiatedItem = {
    ...item,
    filename: intent.filename || item.filename,
    referrer: intent.referrer || item.referrer,
  };
  if (!isEligibleDownload(initiatedItem, settings)) return;
  const key = await digestResourceKey(initiatedItem);
  if (processingDownloadKeys.has(key)) return;
  processingDownloadKeys.add(key);
  try {
    const { pendingPrompts = {} } = await chrome.storage.session.get("pendingPrompts");
    if (hasPendingDownloadPrompt(pendingPrompts, initiatedItem)) return;

    const resource = {
      ...createDownloadResource(initiatedItem),
      pageTitle: intent.pageTitle,
      pageDomain: intent.pageDomain,
    };
    if (!resource) return;
    const promptId = `download-${item.id}`;
    const prompt = {
      id: promptId,
      kind: "download",
      fileType: resource.mediaType,
      downloadId: item.id,
      resource,
    };
    try {
      await createPrompt(prompt);
    } catch (error) {
      console.error("Could not display FluxNet download prompt:", error);
    }
  } finally {
    processingDownloadKeys.delete(key);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "fluxnet:media") {
    void detectMedia(message.resource || {}, sender)
      .then((registered) => sendResponse({ ok: registered === true }))
      .catch((error) => {
        console.error("Could not record browser media:", error);
        sendResponse({ ok: false });
      });
    return true;
  }
  if (message?.type === "fluxnet:open-media-prompt") {
    void (async () => {
      const detectedResources = await readDetectedResources();
      const resource = detectedResources.find((item) => item.url === message.url);
      if (!resource || !resource.downloadable) throw new Error("Media resource is no longer available.");
      await createPrompt({ id: `media-${crypto.randomUUID()}`, kind: "media", resource });
    })().then(() => sendResponse({ ok: true })).catch((error) => {
      console.error("Could not open FluxNet media prompt:", error);
      sendResponse({ ok: false });
    });
    return true;
  }
  if (message?.type === "fluxnet:video-download") {
    void (async () => {
      if (!Number.isInteger(sender.tab?.id) || sender.tab.id < 0) {
        throw new Error("The source browser tab is no longer available.");
      }
      const handoffId = typeof message.handoffId === "string" ? message.handoffId.trim().slice(0, 128) : "";
      if (handoffId && (inFlightHandoffIds.has(handoffId) || processedHandoffIds.has(handoffId))) {
        return { ok: true, duplicateHandoff: true, handoffId };
      }
      if (handoffId) inFlightHandoffIds.add(handoffId);
      try {
        // Path A: Website video handoff (routes page URL through FluxNet yt-dlp + FFmpeg split merge)
        if (message.format === "website-video") {
          let parsedTarget;
          try {
            parsedTarget = new URL(String(message.url || ""));
          } catch {
            throw new Error("The selected video page URL is invalid.");
          }
          if (!["http:", "https:"].includes(parsedTarget.protocol) || parsedTarget.username || parsedTarget.password) {
            throw new Error("Only public HTTP/HTTPS video page URLs are supported.");
          }
          const pageTitle = typeof message.pageTitle === "string" && message.pageTitle.trim()
            ? message.pageTitle.trim().slice(0, 512)
            : String(sender.tab.title || "Video").slice(0, 512);
          const pageDomain = parsedTarget.hostname.slice(0, 512);
          const pageUrl = typeof message.pageUrl === "string" && message.pageUrl
            ? message.pageUrl.slice(0, 2048)
            : parsedTarget.href.slice(0, 2048);
          const fallbackUrl = typeof message.fallbackUrl === "string" && /^https?:\/\//i.test(message.fallbackUrl)
            ? message.fallbackUrl.slice(0, 8192)
            : null;
          const rawQuality = typeof message.desiredQuality === "string"
            ? message.desiredQuality.trim().toLowerCase()
            : "";
          const desiredQuality = ["144", "240", "360", "720", "1080", "mp3"].includes(rawQuality)
            ? rawQuality
            : null;
          const baseFilename = createVideoDownloadFilename({
            url: parsedTarget.href,
            mediaType: "mp4",
            pageTitle,
            pageDomain,
            pageUrl,
            shortcode: typeof message.shortcode === "string" ? message.shortcode : "",
            creator: typeof message.creator === "string" ? message.creator : "",
          });
          const filename = desiredQuality === "mp3"
            ? baseFilename.replace(/\.mp4$/i, ".mp3")
            : baseFilename;
          let loginEnabled = useBrowserLoginForDownloads === true;
          try {
            const pingResp = await sendNativeMessage({ action: "ping" });
            loginEnabled = pingResp?.useBrowserLogin === true;
          } catch {
            // Fall back to cached setting if ping fails; sendDownload will still report the connection error.
          }
          const siteCookies = await exportSiteCookiesIfEnabled(parsedTarget.href, loginEnabled);
          const download = {
            handoffId: handoffId || null,
            url: parsedTarget.href,
            mediaType: "website-video",
            desiredQuality,
            downloadable: true,
            pageTitle,
            pageDomain,
            pageUrl,
            fallbackUrl,
            videoId: typeof message.videoId === "string" ? message.videoId.slice(0, 128) : null,
            sourceId: `website-video:${parsedTarget.href}`,
            tabId: sender.tab.id,
            filename,
            mimeType: null,
            totalBytes: null,
            observedBytes: null,
            width: Number.isInteger(message.width) && message.width > 0 ? message.width : null,
            height: Number.isInteger(message.height) && message.height > 0 ? message.height : null,
            hlsPlaylist: null,
            ...(siteCookies ? { cookies: siteCookies } : {}),
          };
          if (!validateDownloadMessage(download)) {
            throw new Error("The selected website video did not pass download validation.");
          }
          recordFluxnetDownloadUrl(download.url);
          if (download.pageUrl) recordFluxnetDownloadUrl(download.pageUrl);
          const nativeResponse = await sendNativeMessage(createNativeMessage("sendDownload", download));
          if (handoffId) {
            processedHandoffIds.add(handoffId);
            if (processedHandoffIds.size > MAX_HANDOFF_IDS) {
              processedHandoffIds.delete(processedHandoffIds.values().next().value);
            }
          }
          return { ok: true, acked: nativeResponse?.handoffAck !== false, handoffId: download.handoffId, url: download.url, filename: download.filename, sourceId: download.sourceId };
        }

        // Path B: Explicit user-selected video-only fallback stream (e.g. when audio is unavailable)
        if (message.format === "video-only" && message.videoOnly === true) {
          let parsedTarget;
          try {
            parsedTarget = new URL(String(message.url || ""));
          } catch {
            throw new Error("The video-only stream URL is invalid.");
          }
          if (!["http:", "https:"].includes(parsedTarget.protocol) || parsedTarget.username || parsedTarget.password) {
            throw new Error("Only public HTTP/HTTPS media URLs are supported.");
          }
          if (isInstagramAudioOnlyUrl(parsedTarget.href)) {
            throw new Error("Instagram supplied an audio-only DASH track, not a video source.");
          }
          const tabUrl = sender.tab.url || "";
          let pageDomain = parsedTarget.hostname.slice(0, 512);
          try { pageDomain = new URL(tabUrl).hostname.slice(0, 512); } catch { /* fallback */ }
          const pageTitle = typeof message.pageTitle === "string" && message.pageTitle.trim()
            ? message.pageTitle.trim().slice(0, 512)
            : String(sender.tab.title || "Video").slice(0, 512);
          const pageUrl = typeof message.pageUrl === "string" && message.pageUrl
            ? message.pageUrl.slice(0, 2048)
            : tabUrl.slice(0, 2048);
          const filename = createVideoDownloadFilename({
            url: parsedTarget.href,
            mediaType: "mp4",
            pageTitle,
            pageDomain,
            pageUrl,
            shortcode: typeof message.shortcode === "string" ? message.shortcode : "",
            creator: typeof message.creator === "string" ? message.creator : "",
          });
          const download = {
            handoffId: handoffId || null,
            url: parsedTarget.href,
            mediaType: "video-only",
            videoOnly: true,
            downloadable: true,
            pageTitle,
            pageDomain,
            pageUrl,
            videoId: typeof message.videoId === "string" ? message.videoId.slice(0, 128) : null,
            sourceId: `video-only:${parsedTarget.href}`,
            tabId: sender.tab.id,
            filename,
            mimeType: "video/mp4",
            totalBytes: null,
            observedBytes: null,
            width: Number.isInteger(message.width) && message.width > 0 ? message.width : null,
            height: Number.isInteger(message.height) && message.height > 0 ? message.height : null,
            hlsPlaylist: null,
          };
          if (!validateDownloadMessage(download)) {
            throw new Error("The selected video-only stream did not pass download validation.");
          }
          recordFluxnetDownloadUrl(download.url);
          if (download.pageUrl) recordFluxnetDownloadUrl(download.pageUrl);
          const nativeResponse = await sendNativeMessage(createNativeMessage("sendDownload", download));
          if (handoffId) {
            processedHandoffIds.add(handoffId);
            if (processedHandoffIds.size > MAX_HANDOFF_IDS) {
              processedHandoffIds.delete(processedHandoffIds.values().next().value);
            }
          }
          return { ok: true, acked: nativeResponse?.handoffAck !== false, handoffId: download.handoffId, url: download.url, filename: download.filename, sourceId: download.sourceId };
        }

        const detectedResources = await readDetectedResources();
        const lookup = resolveRegisteredTabVideoResource(detectedResources, message, sender.tab.id, videoOnlyMediaResponses);
        const resource = lookup.resource;
        if (isInstagramAudioOnlyUrl(message.url) || (resource && isInstagramAudioOnlyUrl(resource.url))) {
          throw new Error("Instagram supplied an audio-only DASH track, not a complete video source.");
        }
        if (lookup.blockedVideoOnly
          || isConfirmedVideoOnlyDashUrl(message.url, message.trackKind)
          || (resource && (resource.videoOnly === true || isConfirmedVideoOnlyDashUrl(resource.url, message.trackKind)))
          || videoOnlyMediaResponses.has(partialMediaResponseKey(sender.tab.id, message.url))) {
          throw new Error("Instagram supplied a video-only DASH track without audio, not a complete video source.");
        }
        if (!resource || !resource.downloadable || resource.mediaType !== message.format
          || !validateMediaMessage(resource)) {
          throw new Error("The selected video format is no longer available.");
        }
        const expectedSourceId = `${resource.mediaType}:${resource.url}`;
        if (typeof message.sourceId === "string" && message.sourceId) {
          if (lookup.matchedByRotation) {
            const prefix = `${resource.mediaType}:`;
            const sourceUrl = message.sourceId.startsWith(prefix) ? message.sourceId.slice(prefix.length) : "";
            const sourceCanonical = parseInstagramCanonicalIdentity(sourceUrl, resource.mediaType);
            if (!sourceCanonical || sourceCanonical.identity !== lookup.canonicalIdentity) {
              throw new Error("The selected video source no longer matches the detected media identity.");
            }
          } else if (message.sourceId !== expectedSourceId) {
            throw new Error("The selected video source no longer matches the detected media identity.");
          }
        }
        const selectedWidth = Number.isInteger(message.width) && message.width > 0
          ? message.width
          : (resource.width ?? null);
        const selectedHeight = Number.isInteger(message.height) && message.height > 0
          ? message.height
          : (resource.height ?? null);
        const pageTitle = typeof message.pageTitle === "string" && message.pageTitle.trim()
          ? message.pageTitle.trim().slice(0, 512)
          : resource.pageTitle;
        const pageUrl = typeof message.pageUrl === "string" && message.pageUrl
          ? message.pageUrl.slice(0, 2048)
          : (resource.pageUrl || sender.tab.url || "");
        const filename = createVideoDownloadFilename({
          ...resource,
          pageTitle,
          pageUrl,
          shortcode: typeof message.shortcode === "string" ? message.shortcode : "",
          creator: typeof message.creator === "string" ? message.creator : "",
        });
        const download = {
          handoffId: handoffId || null,
          url: resource.url,
          mediaType: resource.mediaType,
          downloadable: resource.downloadable === true,
          pageTitle,
          pageDomain: resource.pageDomain,
          pageUrl,
          videoId: typeof message.videoId === "string" ? message.videoId.slice(0, 128) : null,
          sourceId: expectedSourceId,
          tabId: sender.tab.id,
          filename,
          mimeType: resource.mimeType || null,
          totalBytes: null,
          observedBytes: resource.observedBytes ?? null,
          width: selectedWidth,
          height: selectedHeight,
          hlsPlaylist: resource.hlsPlaylist ?? null,
        };
        if (!validateDownloadMessage(download)) throw new Error("The selected video did not pass download validation.");
        try {
          const parsed = new URL(download.url);
          const pathTail = parsed.pathname.split("/").filter(Boolean).slice(-2).join("/");
          recordBgDiag("BG", "sendDownload", {
            tabId: sender.tab.id,
            handoffId: download.handoffId,
            videoId: download.videoId,
            pathTail,
            filename: download.filename,
            width: download.width,
            height: download.height,
          });
        } catch {
          // ignore diagnostic formatting errors
        }
        const nativeResponse = await sendNativeMessage(createNativeMessage("sendDownload", download));
        if (handoffId) {
          processedHandoffIds.add(handoffId);
          if (processedHandoffIds.size > MAX_HANDOFF_IDS) {
            processedHandoffIds.delete(processedHandoffIds.values().next().value);
          }
        }
        return { ok: true, acked: nativeResponse?.handoffAck !== false, handoffId: download.handoffId, url: download.url, filename: download.filename, sourceId: download.sourceId };
      } finally {
        if (handoffId) inFlightHandoffIds.delete(handoffId);
      }
    })().then(sendResponse).catch((error) => {
      console.error("Could not start the selected FluxNet video download:", error);
      sendResponse({ ok: false, error: error.message });
    });
    return true;
  }
  if (message?.type === "fluxnet:user-download-click") {
    if (message.gestureKind !== "trusted" && message.gestureKind !== "correlated") {
      sendResponse({ ok: false, error: "A recent trusted browser click is required." });
      return false;
    }
    void enqueueDownloadIntent(() => recordUserDownloadClick(message, sender))
      .then(() => sendResponse({ ok: true }))
      .catch((error) => {
        console.error("Could not record a user-clicked download link:", error);
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  }
  if (message?.type === "fluxnet:prompt-decision") {
    void handlePromptDecision(message)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error("Could not process FluxNet prompt decision:", error);
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  }
  if (message?.type === "fluxnet:get-prompt") {
    void chrome.storage.session.get("pendingPrompts")
      .then(({ pendingPrompts = {} }) => sendResponse(pendingPrompts[message.id] ?? null))
      .catch((error) => {
        console.error("Could not load FluxNet prompt:", error);
        sendResponse(null);
      });
    return true;
  }
  if (message?.type === "fluxnet:media-video-only") {
    void markTabResourceVideoOnly(sender.tab?.id, message.url)
      .then((updated) => sendResponse({ ok: true, updated }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "fluxnet:diag-event") {
    const context = typeof message.context === "string" ? message.context.slice(0, 32) : "content";
    const event = typeof message.event === "string" ? message.event.slice(0, 64) : "event";
    recordBgDiag(context, event, {
      tabId: sender.tab?.id ?? null,
      ...(message.payload && typeof message.payload === "object" ? message.payload : {}),
    });
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "fluxnet:content-ready") {
    if (Number.isInteger(sender.tab?.id) && sender.tab.id >= 0) {
      void tabMessenger.handleContentReady(sender.tab.id, sender.tab.url || message.url || "")
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }
  if (message?.type === "fluxnet:pre-discover") {
    void (async () => {
      let parsedTarget;
      try {
        parsedTarget = new URL(String(message.url || ""));
      } catch {
        return { ok: false };
      }
      if (!["http:", "https:"].includes(parsedTarget.protocol) || parsedTarget.username || parsedTarget.password) {
        return { ok: false };
      }
      const now = Date.now();
      for (const [k, ts] of recentPreDiscoverUrls) {
        if (now - ts > PRE_DISCOVER_TTL_MS) recentPreDiscoverUrls.delete(k);
      }
      if (recentPreDiscoverUrls.has(parsedTarget.href)) {
        return { ok: true, cached: true };
      }
      recentPreDiscoverUrls.set(parsedTarget.href, now);
      let loginEnabled = useBrowserLoginForDownloads === true;
      try {
        const pingResp = await sendNativeMessage({ action: "ping" });
        loginEnabled = pingResp?.useBrowserLogin === true;
      } catch {
        // use cached setting
      }
      const siteCookies = await exportSiteCookiesIfEnabled(parsedTarget.href, loginEnabled);
      const resource = {
        url: parsedTarget.href,
        mediaType: "website-video",
        pageTitle: String(message.pageTitle || sender.tab?.title || "Video").slice(0, 512),
        pageDomain: parsedTarget.hostname.slice(0, 512),
        pageUrl: parsedTarget.href,
        ...(Array.isArray(siteCookies) && siteCookies.length > 0 ? { cookies: siteCookies } : {}),
      };
      await sendNativeMessage(createNativeMessage("preDiscover", resource), { allowReconnectRetry: false });
      return { ok: true, preDiscovered: true };
    })().then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "fluxnet:connection-status") {
    void (async () => {
      const connected = message.refresh === true
        ? await connectToFluxNet({ resetFastWindow: true })
        : Boolean((await chrome.storage.local.get("fluxnetConnected")).fluxnetConnected);
      return { ok: true, connected };
    })().then(sendResponse).catch(() => sendResponse({ ok: false, connected: false }));
    return true;
  }
  if (message?.type === "fluxnet:scan-results") {
    void readDetectedResources()
      .then((detectedResources) => sendResponse(detectedResources));
    return true;
  }
  return false;
});

async function handlePromptDecision({ id, decision, remember }) {
  const { pendingPrompts = {} } = await chrome.storage.session.get("pendingPrompts");
  const prompt = pendingPrompts[id];
  if (!prompt) return { ok: false, error: "This prompt has expired." };
  if (decision !== "fluxnet" && decision !== "browser") throw new Error("Invalid prompt decision.");

  if (remember) {
    const settings = await getSettings();
    const updated = downloadPromptDecision(decision, prompt.fileType, true, settings);
    if (updated) await chrome.storage.local.set({ settings: updated });
  }

  let message = "Your browser download will continue normally.";
  if (decision === "fluxnet") {
    const resource = prompt.resource;
    const nativeAction = prompt.kind === "media" ? "sendMedia" : "sendDownload";
    const valid = nativeAction === "sendMedia" ? validateMediaMessage(resource) : validateDownloadMessage(resource);
    if (!valid) throw new Error("Verify the download details before sending.");
    await sendNativeMessage(createNativeMessage(nativeAction, resource));
    if (prompt.kind === "download" && Number.isInteger(prompt.downloadId)) {
      await cancelDuplicateBrowserDownload(prompt.downloadId);
    }
    message = prompt.kind === "media"
      ? "Sent to FluxNet. Choose a destination in the app to queue it."
      : "Sent to FluxNet. The browser download has been cancelled.";
  }
  delete pendingPrompts[id];
  await chrome.storage.session.set({ pendingPrompts });
  return { ok: true, message };
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const classified = classifyMediaUrl(details.url);
    if (!classified || classified.downloadable) return;
    void chrome.tabs.get(details.tabId)
      .then((tab) => detectMedia({ url: details.url, pageTitle: tab.title }, { tab }))
      .catch((error) => console.debug("FluxNet could not inspect the requesting tab:", error));
  },
  { urls: ["http://*/*", "https://*/*"], types: ["main_frame", "sub_frame", "xmlhttprequest", "media", "other"] },
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (isInstagramAudioOnlyUrl(details.url)) return;
    if (isPartialMediaResponse(details.url, details.statusCode, details.responseHeaders || [])) {
      const key = partialMediaResponseKey(details.tabId, details.url);
      partialMediaResponses.add(key);
      if (partialMediaResponses.size > 2_000) partialMediaResponses.delete(partialMediaResponses.values().next().value);
      void tabMessenger.sendToTab(details.tabId, {
        type: "fluxnet:resource-rejected",
        url: details.url,
        reason: "Instagram returned an invalid or unrecoverable partial media response.",
      }, { queueOnUnavailable: true });
      void updateDetectedResources((detectedResources) => {
        const rejectedIdentity = browserMediaIdentity({ url: details.url, mediaType: "mp4" });
        const next = detectedResources.filter((resource) => !(resource.tabId === details.tabId
          && resource.mediaType === "mp4"
          && browserMediaIdentity(resource) === rejectedIdentity));
        if (next.length === detectedResources.length) {
          return { changed: false, resources: detectedResources, result: false };
        }
        return {
          changed: true,
          resources: next,
          result: true,
          afterCommit: async () => {
            void chrome.runtime.sendMessage({ type: "fluxnet:resource-updated" }).catch(() => {});
          },
        };
      }).catch((error) => console.debug("FluxNet could not discard a partial media response:", error));
      return;
    }
    const header = details.responseHeaders?.find((item) => item.name.toLowerCase() === "content-type");
    const mimeType = header?.value?.split(";")[0]?.trim().toLowerCase() || "";
    // Video-only network sniffer (adapted from lolizei/Video-grabber shared/media.js, MIT):
    // never sniff image/*, audio/*, or raw HLS/DASH segment chunks.
    if (!/^video\//i.test(mimeType) || mimeType === "video/mp2t" || mimeType.includes("iso.segment")) return;
    if (/\.(?:gif|gifv|webp|png|jpe?g|svg|avif|ts|m4s|cmfv|cmfa|m4f)(?:[?#]|$)/i.test(details.url)) return;
    partialMediaResponses.delete(partialMediaResponseKey(details.tabId, details.url));
    void chrome.tabs.get(details.tabId).then((tab) => (
      detectMedia({ url: details.url, mimeType, pageTitle: tab.title }, { tab })
    )).catch((error) => console.debug("FluxNet could not inspect the requesting tab:", error));
  },
  { urls: ["http://*/*", "https://*/*"], types: ["main_frame", "sub_frame", "xmlhttprequest", "media", "other"] },
  ["responseHeaders"],
);

chrome.downloads.onCreated.addListener((item) => {
  void detectBrowserDownload(item).catch((error) => console.error("Could not process browser download event:", error));
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void clearActionBadge(tabId);
  void tabMessenger.handleTabActivated(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading" || changeInfo.url) {
    void clearActionBadge(tabId);
  }
  void tabMessenger.handleTabUpdated(tabId, changeInfo, tab);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabMessenger.handleTabRemoved(tabId);
  const prefix = `${tabId}:`;
  for (const key of partialMediaResponses) {
    if (key.startsWith(prefix)) partialMediaResponses.delete(key);
  }
  for (const key of videoOnlyMediaResponses) {
    if (key.startsWith(prefix)) videoOnlyMediaResponses.delete(key);
  }
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  tabMessenger.handleTabReplaced(addedTabId, removedTabId);
  const prefix = `${removedTabId}:`;
  for (const key of partialMediaResponses) {
    if (key.startsWith(prefix)) partialMediaResponses.delete(key);
  }
  for (const key of videoOnlyMediaResponses) {
    if (key.startsWith(prefix)) videoOnlyMediaResponses.delete(key);
  }
});

chrome.windows.onRemoved.addListener((windowId) => {
  void chrome.storage.session.get("pendingPrompts").then(async ({ pendingPrompts = {} }) => {
    for (const [id, prompt] of Object.entries(pendingPrompts)) {
      if (prompt.windowId === windowId) delete pendingPrompts[id];
    }
    await chrome.storage.session.set({ pendingPrompts });
  }).catch((error) => console.error("Could not clear closed prompt:", error));
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings) return;
  const settings = normalizeSettings(changes.settings.newValue);
  void chrome.tabs.query({}).then((tabs) => {
    tabs.forEach((tab) => {
      if (!Number.isInteger(tab.id) || tab.id < 0 || !isMessageableTabUrl(tab.url)) return;
      void tabMessenger.sendToTab(tab.id, { type: "fluxnet:settings", settings }, { tabUrl: tab.url });
    });
  }).catch((error) => console.error("Could not update settings in open tabs:", error));
});

void clearActionBadge();
