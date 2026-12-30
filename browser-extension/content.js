(() => {
const DIRECT_VIDEO_TYPES = new Set(["mp4", "webm"]);
const STREAM_TYPES = new Map([["m3u8", "hls"], ["mpd", "dash"]]);
const NON_VIDEO_EXTENSIONS = new Set([
  "aac", "aiff", "amr", "apk", "ac3", "csv", "dmg", "doc", "docx", "exe",
  "flac", "gif", "gz", "iso", "jpeg", "jpg", "m4a", "m4b", "mid", "midi", "mp2",
  "mp3", "msi", "opus", "pdf", "png", "ppt", "pptx", "rar", "7z", "tar",
  "txt", "wav", "webp", "wma", "xls", "xlsx", "zip",
]);
let settings = { automaticVideoDetection: true, automaticDownloadDetection: true, videoOverlay: true, excludedDomains: [] };
const overlays = new Map();
const trackedVideos = new Set();
const watchedVideos = new WeakSet();
const resizeObservedVideos = new WeakSet();
const videoElementIds = new WeakMap();
let nextVideoElementId = 1;
const confirmedVideoResources = new Map();
const blobToMediaUrl = new Map();
const FLUXNET_CONTENT_BUILD_ID = "phase-a1-diag-v3";
const CONTENT_TAKEOVER_EVENT = "fluxnet:content-takeover";
const CONTENT_INSTANCE_ID = (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
  ? crypto.randomUUID()
  : `fluxnet-content-${Date.now()}-${Math.random().toString(16).slice(2)}`;
let instanceDisposed = false;
let resourcePerfObserver = null;
let mseBridgeActive = false;
let observedMseBuildId = "";
let confirmedResourceSeq = 0;
let nextHandoffSeq = 1;

function isExtensionContextInvalidated(error) {
  if (instanceDisposed) return true;
  const msg = error instanceof Error ? error.message : String(error || "");
  return /extension context invalidated|message port closed|context invalidated/i.test(msg);
}

function removeOrphanedOverlayHosts() {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
  try {
    document.querySelectorAll('[data-fluxnet-video-overlay="true"]').forEach((host) => {
      try { host.remove(); } catch { /* ignore */ }
    });
  } catch {
    // ignore in minimal test harnesses
  }
}

// Take over cleanly from any previous content-script instance (same isolated world OR invalidated old world).
try {
  if (typeof window !== "undefined" && typeof window.__fluxnetContentTeardown === "function") {
    window.__fluxnetContentTeardown();
  }
} catch {
  // ignore teardown error from prior instance
}
try {
  if (typeof CustomEvent === "function" && typeof document !== "undefined" && typeof document.dispatchEvent === "function") {
    document.dispatchEvent(new CustomEvent(CONTENT_TAKEOVER_EVENT, { detail: { instanceId: CONTENT_INSTANCE_ID } }));
  }
} catch {
  // ignore in non-DOM test harnesses
}
removeOrphanedOverlayHosts();

let preferredQuality = null;
try {
  if (chrome?.storage?.local?.get) {
    void Promise.resolve(chrome.storage.local.get("fluxnetPreferredQuality")).then((stored) => {
      const val = stored?.fluxnetPreferredQuality;
      preferredQuality = typeof val === "string" && val.trim() ? val.trim().toLowerCase() : null;
    }).catch(() => {});
  }
  if (chrome?.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes?.fluxnetPreferredQuality) return;
      const val = changes.fluxnetPreferredQuality.newValue;
      preferredQuality = typeof val === "string" && val.trim() ? val.trim().toLowerCase() : null;
    });
  }
} catch {
  /* ignore in non-extension harnesses */
}

function createHandoffId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `handoff-${Date.now()}-${nextHandoffSeq++}`;
}

function isConfirmedInstagramVideoOnlyUrl(rawUrl, explicitTrackKind = "") {
  if (explicitTrackKind === "video-only") return true;
  if (globalThis.FluxNetVideoMedia?.isInstagramVideoOnlyMediaUrl) {
    return globalThis.FluxNetVideoMedia.isInstagramVideoOnlyMediaUrl(rawUrl);
  }
  return false;
}

function safeDiagHash(value) {
  const str = String(value || "");
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function safeDiagUrlTag(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return { hash: "", pathTail: "" };
  try {
    const parsed = new URL(rawUrl);
    const canonical = `${parsed.origin}${parsed.pathname}`;
    const segments = parsed.pathname.split("/").filter(Boolean);
    return { hash: safeDiagHash(canonical), pathTail: segments.slice(-2).join("/") };
  } catch {
    return { hash: safeDiagHash(rawUrl), pathTail: "" };
  }
}

function syncContentDomDiag(lastEvent = "sync") {
  try {
    if (!isInstagramHost()) return;
    if (typeof document === "undefined" || !document.documentElement?.dataset) return;
    const overlaySummaries = [...overlays.values()].slice(0, 12).map((ov) => ({
      videoId: ov.videoId,
      generation: ov.boundGeneration ?? null,
      shortcodeHash: ov.boundShortcode ? safeDiagHash(ov.boundShortcode) : "",
      trackKind: ov.trackKind || "",
      sourceReset: Boolean(ov.sourceReset),
      overlayUrl: safeDiagUrlTag(ov.url),
      selectedQualityUrl: ov.quality?.value ? safeDiagUrlTag(ov.quality.value) : null,
      selectedFormat: ov.format?.value || "",
      availableSourcesCount: Array.isArray(ov.availableSources) ? ov.availableSources.length : 0,
      registeredSourcesCount: Array.isArray(ov.availableSources)
        ? ov.availableSources.filter((s) => s.registered === true).length
        : 0,
      pendingSourcesCount: Array.isArray(ov.availableSources)
        ? ov.availableSources.filter((s) => s.pending === true).length
        : 0,
      downloadDisabled: Boolean(ov.download?.disabled),
      statusText: String(ov.status?.textContent || "").slice(0, 160),
    }));
    const blobMappingSummaries = [...blobToMediaUrl.entries()].slice(-12).map(([blobUrl, info]) => ({
      blobHash: safeDiagHash(blobUrl),
      generation: info.generation,
      trackKind: info.trackKind,
      dims: info.width && info.height ? `${info.width}x${info.height}` : "",
      mediaUrl: safeDiagUrlTag(info.mediaUrl),
    }));
    let domMseBuild = observedMseBuildId;
    if (!domMseBuild && document.documentElement.dataset.fluxnetMseDiag) {
      try {
        domMseBuild = JSON.parse(document.documentElement.dataset.fluxnetMseDiag)?.build || "";
      } catch {
        // ignore
      }
    }
    document.documentElement.dataset.fluxnetContentDiag = JSON.stringify({
      build: FLUXNET_CONTENT_BUILD_ID,
      extensionId: typeof chrome !== "undefined" ? (chrome.runtime?.id || "") : "",
      observedMseBuild: domMseBuild,
      buildMatch: Boolean(domMseBuild && domMseBuild === FLUXNET_CONTENT_BUILD_ID),
      contentStarted: true,
      mseBridgeActive,
      lastEvent,
      at: Date.now(),
      trackedVideosCount: trackedVideos.size,
      confirmedResourcesCount: confirmedVideoResources.size,
      sentCandidatesCount: sentCandidateUrls.size,
      registrationFailuresCount: registrationFailures.size,
      blobMappings: blobMappingSummaries,
      overlays: overlaySummaries,
    });
  } catch {
    // ignore
  }
}

function contentDiag(event, payload) {
  try {
    if (!isInstagramHost()) return;
    if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn("[FluxNet-Diag][Content]", event, payload);
    }
    syncContentDomDiag(event);
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      void chrome.runtime.sendMessage({
        type: "fluxnet:diag-event",
        context: "content",
        event,
        payload,
      }).catch(() => {});
    }
  } catch {
    // ignore
  }
}
const sentCandidateUrls = new Set();
const candidateRegistrations = new Map();
const registrationFailures = new Map();
const downloadGestureTracker = globalThis.FluxNetDownloadGesture.createDownloadGestureTracker();
let currentPageKey = typeof location.href === "string"
  ? `${location.origin || ""}${location.pathname || ""}${location.search || ""}`
  : "";

function getVideoId(video) {
  if (!videoElementIds.has(video)) {
    videoElementIds.set(video, `vid-${nextVideoElementId++}`);
  }
  return videoElementIds.get(video);
}

function getCurrentPageKey() {
  return typeof location.href === "string"
    ? `${location.origin || ""}${location.pathname || ""}${location.search || ""}`
    : "";
}

function refreshWebsiteVideoOverlay(overlay, { closeIfUrlChanged = true } = {}) {
  if (!overlay?.websiteVideo || !overlay.video?.isConnected) return false;
  const context = extractVideoContext(overlay.video);
  const liveUrl = context.pageUrl && /^https?:\/\//i.test(context.pageUrl) ? context.pageUrl : overlay.url;
  const liveSrc = overlay.video.currentSrc || overlay.video.src || "";
  const urlChanged = Boolean(liveUrl && liveUrl !== overlay.url);
  const srcChanged = liveSrc !== overlay.boundBlobSrc || Boolean(overlay.sourceReset);
  const liveWidth = overlay.video.videoWidth || null;
  const liveHeight = overlay.video.videoHeight || null;
  const dimsChanged = Boolean(liveHeight && liveHeight !== overlay.height);
  if (!urlChanged && !srcChanged && !dimsChanged) return false;

  if (urlChanged && closeIfUrlChanged && activeOpenOverlay === overlay) {
    closeOverlayPanel(overlay);
  }
  if (urlChanged) {
    overlay.url = liveUrl;
    overlay.width = liveWidth;
    overlay.height = liveHeight;
    overlay.downloadStarted = false;
    overlay.message = "Video detected. Choose a quality and click Download.";
    overlay.availableSources = [{
      url: liveUrl,
      sourceId: `website-video:${liveUrl}`,
      mediaType: "website-video",
      width: liveWidth,
      height: liveHeight,
      registered: true,
    }];
  } else {
    if (liveWidth) overlay.width = liveWidth;
    if (liveHeight) overlay.height = liveHeight;
    for (const src of overlay.availableSources || []) {
      if (src.mediaType === "website-video") {
        src.width = overlay.width;
        src.height = overlay.height;
      }
    }
  }
  overlay.boundBlobSrc = liveSrc;
  overlay.sourceReset = false;
  if (overlay.download) overlay.download.disabled = false;
  updateSelector(overlay);
  return true;
}

function syncPageNavigationState() {
  const nextPageKey = getCurrentPageKey();
  if (!nextPageKey || nextPageKey === currentPageKey) return;
  currentPageKey = nextPageKey;
  // Prune unattached resources from the previous SPA route so stale videos
  // cannot bind to newly rendered players on the new Instagram route.
  for (const [url, resource] of confirmedVideoResources.entries()) {
    if (!resource.attachedVideo || !resource.attachedVideo.isConnected) {
      confirmedVideoResources.delete(url);
    }
  }
  // Part 36: Refresh recycled website-video overlays (e.g. YouTube SPA watch?v=A -> watch?v=B)
  // so the overlay immediately points to the new video and never goes silent.
  for (const overlay of overlays.values()) {
    if (overlay.websiteVideo) {
      refreshWebsiteVideoOverlay(overlay, { closeIfUrlChanged: true });
    }
  }
}

function extractVideoContext(video) {
  let pageUrl = typeof location.href === "string" ? location.href : "";
  let shortcode = "";
  let creator = "";
  const parseHref = (href) => {
    try {
      const parsed = new URL(href, pageUrl || undefined);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
      if (host !== "instagram.com" && !host.endsWith(".instagram.com")) return null;
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (segments.length >= 2 && ["reel", "reels", "p", "tv"].includes(segments[0].toLowerCase())) {
        if (/^[A-Za-z0-9_-]{5,64}$/.test(segments[1])) {
          return { href: parsed.href, shortcode: segments[1], creator: "" };
        }
      } else if (segments.length >= 3 && ["reel", "reels", "p", "tv"].includes(segments[1].toLowerCase())) {
        if (/^[A-Za-z0-9_-]{5,64}$/.test(segments[2])) {
          return {
            href: parsed.href,
            shortcode: segments[2],
            creator: /^[A-Za-z0-9._]{1,40}$/.test(segments[0]) ? segments[0] : "",
          };
        }
      } else if (segments.length >= 3 && segments[0].toLowerCase() === "stories") {
        if (/^[A-Za-z0-9_-]{5,64}$/.test(segments[2])) {
          return {
            href: parsed.href,
            shortcode: segments[2],
            creator: /^[A-Za-z0-9._]{1,40}$/.test(segments[1]) ? segments[1] : "",
          };
        }
      }
    } catch {
      return null;
    }
    return null;
  };

  if (typeof video?.closest === "function") {
    const container = video.closest("article") || video.closest('[role="presentation"]');
    if (container && typeof container.querySelectorAll === "function") {
      for (const link of container.querySelectorAll('a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"], a[href*="/tv/"]')) {
        const found = parseHref(link.href || link.getAttribute?.("href") || "");
        if (found) {
          pageUrl = found.href;
          shortcode = found.shortcode;
          if (found.creator) creator = found.creator;
          break;
        }
      }
      if (!creator) {
        const headerLink = container.querySelector?.('header a[href^="/"]');
        const rawPath = headerLink?.getAttribute?.("href") || "";
        const firstSeg = rawPath.split("/").filter(Boolean)[0] || "";
        if (firstSeg && !["reel", "reels", "p", "tv", "explore", "stories"].includes(firstSeg.toLowerCase())
          && /^[A-Za-z0-9._]{1,40}$/.test(firstSeg)) {
          creator = firstSeg;
        }
      }
    }
  }
  if (!shortcode && pageUrl) {
    const fromLocation = parseHref(pageUrl);
    if (fromLocation) {
      shortcode = fromLocation.shortcode;
      if (!creator && fromLocation.creator) creator = fromLocation.creator;
    }
  }
  // Facebook feed / watch / reel permalink extraction so feed videos resolve to their own post URL
  try {
    const currentHost = String(location?.hostname || "").toLowerCase().replace(/^www\./, "");
    if ((currentHost === "facebook.com" || currentHost.endsWith(".facebook.com") || currentHost === "fb.watch")
      && typeof video?.closest === "function") {
      const fbContainer = video.closest('[role="article"]') || video.closest("article") || video.parentElement?.parentElement;
      if (fbContainer && typeof fbContainer.querySelectorAll === "function") {
        for (const link of fbContainer.querySelectorAll('a[href*="/videos/"], a[href*="/reel/"], a[href*="/watch"]')) {
          try {
            const parsed = new URL(link.href || link.getAttribute?.("href") || "", pageUrl || undefined);
            if (["http:", "https:"].includes(parsed.protocol)) {
              pageUrl = parsed.href;
              break;
            }
          } catch {
            // ignore malformed href
          }
        }
      }
    }
    // Generic video-card permalink extraction for inline/hover previews on listing pages
    // (e.g. YouTube Home feed, Search results, Channel grid, Shorts cards)
    if ((currentHost === "youtube.com" || currentHost.endsWith(".youtube.com"))
      && typeof video?.closest === "function") {
      const locPath = String(location?.pathname || "").toLowerCase();
      const onWatchOrShort = locPath === "/watch" || locPath.startsWith("/shorts/");
      if (!onWatchOrShort) {
        const card = video.closest(
          "ytd-video-preview, ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-reel-video-renderer, article",
        );
        if (card && typeof card.querySelectorAll === "function") {
          for (const link of card.querySelectorAll('a[href*="/watch?v="], a[href*="/shorts/"]')) {
            try {
              const parsed = new URL(link.href || link.getAttribute?.("href") || "", pageUrl || undefined);
              if (["http:", "https:"].includes(parsed.protocol)) {
                pageUrl = parsed.href;
                break;
              }
            } catch {
              // ignore malformed href
            }
          }
        }
      }
    }
  } catch {
    // ignore DOM traversal errors
  }
  return { pageUrl, shortcode, creator };
}
/* DEV_DIAGNOSTICS_START */
const overlayDiagnosticIds = new WeakMap();
let nextOverlayDiagnosticId = 1;
function overlayDiagnostic(event, details = {}) {
  if (globalThis.__FLUXNET_OVERLAY_DIAGNOSTICS__ !== true) return;
  console.debug("[FluxNet overlay diagnostic]", {
    event,
    time: performance.now(),
    ...(typeof details === "function" ? details() : details),
  });
}
function overlayVideoId(video) {
  if (!video) return null;
  if (!overlayDiagnosticIds.has(video)) overlayDiagnosticIds.set(video, `video-${nextOverlayDiagnosticId++}`);
  return overlayDiagnosticIds.get(video);
}
function diagnosticUrlIdentity(rawUrl) {
  try {
    const url = new URL(rawUrl, location.href);
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return String(rawUrl || "").split(/[?#]/, 1)[0];
  }
}
function diagnosticRect(element) {
  const rect = element.getBoundingClientRect();
  return { x: rect.x, y: rect.y, top: rect.top, right: rect.right, bottom: rect.bottom,
    left: rect.left, width: rect.width, height: rect.height };
}
/* DEV_DIAGNOSTICS_END */
let refreshQueued = false;
let positionQueued = false;
const videoResizeObserver = new ResizeObserver(() => schedulePositionOverlays());

function playerCandidates() {
  syncPageNavigationState();
  for (const [video, overlay] of overlays.entries()) {
    const liveSrc = video.currentSrc || video.src || "";
    if (video.isConnected && overlay.boundBlobSrc && liveSrc && overlay.boundBlobSrc !== liveSrc) {
      if (overlay.websiteVideo) {
        // Website-video overlays (e.g. YouTube ad->content swap or SPA video change)
        // rebind in place instead of destroying the overlay host.
        refreshWebsiteVideoOverlay(overlay, { closeIfUrlChanged: true });
        continue;
      }
      // Instagram recycled this <video> element for a different blob stream.
      overlay.host.remove?.();
      overlays.delete(video);
      for (const [url, resource] of confirmedVideoResources.entries()) {
        if (resource.attachedVideo === video) confirmedVideoResources.delete(url);
      }
    }
  }
  return [...trackedVideos].map((video) => {
    const rect = video.getBoundingClientRect();
    const style = getComputedStyle(video);
    const existingOverlay = overlays.get(video);
    return {
      video,
      videoId: getVideoId(video),
      boundUrl: existingOverlay?.url || null,
      blobSrc: video.currentSrc || video.src || "",
      urls: [...new Set([video.currentSrc, video.src,
        ...[...video.querySelectorAll("source")].map((source) => source.src)].filter(Boolean))],
      visible: video.isConnected && video.videoWidth > 0 && video.videoHeight > 0
        && video.getClientRects().length > 0 && style.display !== "none" && style.visibility !== "hidden"
          && style.opacity !== "0"
        && rect.width >= 80 && rect.height >= 50 && rect.bottom > 0 && rect.top < innerHeight
        && rect.right > 0 && rect.left < innerWidth,
      width: video.videoWidth,
      height: video.videoHeight,
      playing: !video.paused && !video.ended,
    };
  });
}

function isInstagramHost() {
  const host = String(location?.hostname || "").toLowerCase().replace(/\.$/, "");
  return host === "instagram.com" || host.endsWith(".instagram.com");
}

function attachConfirmedVideoResources() {
  const players = playerCandidates();
  for (const resource of confirmedVideoResources.values()) {
    if (resource.attachedVideo && !resource.attachedVideo.isConnected) {
      resource.attachedVideo = null;
    }
    if (resource.attachedVideo) continue;
    const player = players.find((candidate) => candidate.visible && candidate.urls.includes(resource.url))?.video;
    if (player && addPlayerOverlay(player, resource.url, resource.mimeType || "", {
      width: player.videoWidth,
      height: player.videoHeight,
      manifestVariants: resource.manifestVariants,
      manifestAudioTracks: resource.manifestAudioTracks,
      hlsPlaylist: resource.hlsPlaylist,
      availableSources: resource.downloadable && resource.hlsPlaylist ? [{
        url: resource.url,
        mediaType: "hls",
        width: player.videoWidth,
        height: player.videoHeight,
        registered: true,
      }] : undefined,
      manifestStatus: resource.manifestStatus,
    })) {
      resource.attachedVideo = player;
    }
  }
  // Exact MSE blob-to-CDN correlation (populated by instagram-mse-bridge.js).
  // Binds each <video src="blob:..."> strictly to the exact CDN MP4 URL that
  // fed bytes into that <video> element's own video SourceBuffer.
  for (const candidate of players) {
    if (!candidate.visible || !candidate.blobSrc || !candidate.blobSrc.startsWith("blob:")) continue;
    const mapping = blobToMediaUrl.get(candidate.blobSrc);
    if (!mapping || !mapping.mediaUrl) continue;
    const mappedMediaUrl = mapping.mediaUrl;
    const matchedResource = [...confirmedVideoResources.values()]
      .filter((resource) => sameMediaResourceUrl(resource.url, mappedMediaUrl))
      .sort((left, right) => right.receivedAt - left.receivedAt)[0];
    if (!matchedResource) continue;
    const videoOnly = matchedResource.videoOnly === true
      || isConfirmedInstagramVideoOnlyUrl(matchedResource.url, mapping.trackKind);
    const ctx = extractVideoContext(candidate.video);
    const resolvedWidth = Number.isInteger(mapping.width) && mapping.width > 0
      ? mapping.width
      : candidate.video.videoWidth;
    const resolvedHeight = Number.isInteger(mapping.height) && mapping.height > 0
      ? mapping.height
      : candidate.video.videoHeight;
    const videoOnlySources = [];
    if (videoOnly) {
      if (ctx.pageUrl && /^https?:\/\//i.test(ctx.pageUrl)) {
        videoOnlySources.push({
          url: ctx.pageUrl,
          sourceId: `website-video:${ctx.pageUrl}`,
          mediaType: "website-video",
          fallbackUrl: matchedResource.url,
          width: resolvedWidth,
          height: resolvedHeight,
          registered: true,
        });
      }
      videoOnlySources.push({
        url: matchedResource.url,
        sourceId: `video-only:${matchedResource.url}`,
        mediaType: "video-only",
        videoOnly: true,
        width: resolvedWidth,
        height: resolvedHeight,
        registered: true,
      });
    }
    if (addPlayerOverlay(candidate.video, matchedResource.url, matchedResource.mimeType || "video/mp4", {
      width: resolvedWidth,
      height: resolvedHeight,
      mseGeneration: mapping.generation,
      trackKind: videoOnly ? "video-only" : (mapping.trackKind || "muxed"),
      boundShortcode: ctx.shortcode || mapping.shortcode || "",
      manifestVariants: matchedResource.manifestVariants,
      manifestAudioTracks: matchedResource.manifestAudioTracks,
      hlsPlaylist: matchedResource.hlsPlaylist,
      availableSources: videoOnly
        ? videoOnlySources
        : (matchedResource.downloadable && matchedResource.hlsPlaylist ? [{
          url: matchedResource.url,
          mediaType: "hls",
          width: resolvedWidth,
          height: resolvedHeight,
          registered: true,
        }] : undefined),
      manifestStatus: videoOnly
        ? "Video-only DASH detected in browser. FluxNet will fetch complete audio and video, or choose Video only below."
        : matchedResource.manifestStatus,
    })) {
      matchedResource.attachedVideo = candidate.video;
      contentDiag("overlay-bind-mse", {
        videoId: candidate.videoId,
        shortcode: ctx.shortcode || mapping.shortcode || "",
        generation: mapping.generation,
        trackKind: videoOnly ? "video-only" : (mapping.trackKind || "muxed"),
        blobHash: safeDiagHash(candidate.blobSrc),
        mappedUrl: safeDiagUrlTag(mappedMediaUrl),
        confirmedUrl: safeDiagUrlTag(matchedResource.url),
        width: resolvedWidth,
        height: resolvedHeight,
      });
    }
  }
  // Fail closed on Instagram (and whenever the MSE bridge is active):
  // NEVER fall back to blind timing-based attachment ("currently playing video"),
  // which can attach a preloaded feed/Reel video to an unbound playing video.
  if (mseBridgeActive || isInstagramHost()) return;

  const activePageKey = getCurrentPageKey();
  const unattached = [...confirmedVideoResources.values()]
    .filter((resource) => !resource.attachedVideo
      && Date.now() - resource.receivedAt <= 15_000
      && (!activePageKey || !resource.pageKey || resource.pageKey === activePageKey))
    .sort((left, right) => right.receivedAt - left.receivedAt);
  if (!unattached.length) return;
  // Deduplicate unattached resources by canonical media identity. If multiple
  // distinct CDN videos arrived without a direct URL match, refuse ambiguous
  // auto-association rather than attaching the wrong video to a blob player.
  const distinctUnattached = [];
  for (const candidate of unattached) {
    if (!distinctUnattached.some((existing) => sameMediaResourceUrl(existing.url, candidate.url))) {
      distinctUnattached.push(candidate);
    }
  }
  if (distinctUnattached.length !== 1) return;
  const pending = distinctUnattached[0];
  const player = globalThis.FluxNetVideoMedia.selectVideoOverlayPlayer(players, pending.url);
  if (player && addPlayerOverlay(player, pending.url, pending.mimeType || "", {
    width: player.videoWidth,
    height: player.videoHeight,
    manifestVariants: pending.manifestVariants,
    manifestAudioTracks: pending.manifestAudioTracks,
    hlsPlaylist: pending.hlsPlaylist,
    availableSources: pending.downloadable && pending.hlsPlaylist ? [{
      url: pending.url,
      mediaType: "hls",
      width: player.videoWidth,
      height: player.videoHeight,
      registered: true,
    }] : undefined,
    manifestStatus: pending.manifestStatus,
  })) {
    pending.attachedVideo = player;
  }
}

function classifyMediaUrl(rawUrl, mimeType = "", playableVideo = false) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  if (globalThis.FluxNetVideoMedia?.isInstagramAudioOnlyMediaUrl?.(url)) return null;
  if (globalThis.FluxNetVideoMedia?.isInstagramVideoOnlyMediaUrl?.(url)) {
    return { url: url.href, mediaType: "mp4", downloadable: false, videoOnly: true };
  }
  const extension = url.pathname.toLowerCase().split(".").pop();
  if (STREAM_TYPES.has(extension)) return { url: url.href, mediaType: STREAM_TYPES.get(extension), downloadable: false };
  if (NON_VIDEO_EXTENSIONS.has(extension)) return null;
  const normalizedMime = String(mimeType).split(";")[0].trim().toLowerCase();
  if (normalizedMime.startsWith("image/") || normalizedMime.startsWith("audio/")
    || ["application/pdf", "application/zip", "application/x-zip-compressed", "application/x-msdownload",
      "application/x-executable", "text/html", "text/plain"].includes(normalizedMime)) return null;
  if (DIRECT_VIDEO_TYPES.has(extension)) return { url: url.href, mediaType: extension, downloadable: true };
  const mimeVideoType = /^(?:video\/)(mp4|webm)$/.exec(normalizedMime)?.[1];
  if (mimeVideoType) return { url: url.href, mediaType: mimeVideoType, downloadable: true };
  if (playableVideo && !NON_VIDEO_EXTENSIONS.has(extension)
    && (!normalizedMime || normalizedMime === "application/octet-stream" || normalizedMime === "binary/octet-stream"
      || normalizedMime.startsWith("video/"))) {
    return { url: url.href, mediaType: "unsupported-video", downloadable: false };
  }
  return null;
}

function normalizeSettings(value = {}) {
  return {
    automaticVideoDetection: value.automaticVideoDetection !== false,
    automaticDownloadDetection: value.automaticDownloadDetection !== false,
    videoOverlay: value.videoOverlay !== false,
    excludedDomains: Array.isArray(value.excludedDomains)
      ? value.excludedDomains.map((domain) => String(domain).toLowerCase())
      : [],
  };
}

function isExcludedPage() {
  const hostname = location.hostname.toLowerCase().replace(/\.$/, "");
  return settings.excludedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

function sendCandidate(url, metadata = {}) {
  if (instanceDisposed || !settings.automaticVideoDetection || isExcludedPage()) return Promise.resolve(false);
  const classified = classifyMediaUrl(url, metadata.mimeType || "", metadata.playableVideo === true);
  if (!classified) return Promise.resolve(false);
  if (sentCandidateUrls.has(classified.url)) return Promise.resolve(true);
  const pending = candidateRegistrations.get(classified.url);
  if (pending) return pending;

  const entry = performance.getEntriesByName(classified.url, "resource").at(-1);
  const resource = {
    url: classified.url,
    pageTitle: document.title.slice(0, 512),
    mimeType: metadata.mimeType || "",
    observedBytes: entry && Number.isFinite(entry.transferSize) && entry.transferSize > 0 ? entry.transferSize : null,
    width: metadata.width || null,
    height: metadata.height || null,
    fromPlayer: metadata.fromPlayer === true,
    playableVideo: metadata.playableVideo === true,
  };
  const registration = Promise.resolve()
    .then(() => chrome.runtime.sendMessage({ type: "fluxnet:media", resource }))
    .then((result) => {
      if (!result?.ok) throw new Error("FluxNet did not confirm this video source.");
      sentCandidateUrls.add(classified.url);
      registrationFailures.delete(classified.url);
      if (sentCandidateUrls.size > 500) sentCandidateUrls.delete(sentCandidateUrls.values().next().value);
      updateOverlaySourceRegistration(classified.url, true);
      return true;
    })
    .catch((error) => {
      if (isExtensionContextInvalidated(error)) {
        teardownInstance();
        return false;
      }
      registrationFailures.set(classified.url, error instanceof Error ? error.message : String(error));
      if (registrationFailures.size > 500) registrationFailures.delete(registrationFailures.keys().next().value);
      updateOverlaySourceRegistration(classified.url, false);
      console.debug("FluxNet could not confirm a detected video:", error);
      return false;
    })
    .finally(() => candidateRegistrations.delete(classified.url));
  candidateRegistrations.set(classified.url, registration);
  updateOverlaySourceRegistration(classified.url, false);
  return registration;
}

function qualityLabel(width, height) {
  if (!Number.isInteger(height) || height <= 0) return "Resolution unavailable";
  const prefix = `${height}p`;
  return Number.isInteger(width) && width > 0 ? `${prefix} (${width} × ${height})` : prefix;
}

function updateOverlaySourceRegistration(url, registered) {
  for (const overlay of overlays.values()) {
    const source = overlay.availableSources.find((item) => item.url === url);
    if (!source) continue;
    source.registered = registered;
    source.pending = registered ? false : candidateRegistrations.has(url);
    source.registrationError = registered ? "" : registrationFailures.get(url) || "";
    updateSelector(overlay);
  }
}

function registrationState(url) {
  return {
    registered: sentCandidateUrls.has(url),
    pending: candidateRegistrations.has(url),
    registrationError: registrationFailures.get(url) || "",
  };
}

function sameMediaResourceUrl(leftValue, rightValue) {
  try {
    const left = new URL(leftValue);
    const right = new URL(rightValue);
    const isInstagramCdn = (url) => url.hostname === "cdninstagram.com"
      || url.hostname.endsWith(".cdninstagram.com")
      || url.hostname === "fbcdn.net" || url.hostname.endsWith(".fbcdn.net");
    left.hash = "";
    right.hash = "";
    if (isInstagramCdn(left) && isInstagramCdn(right)) {
      const extractAssetId = globalThis.FluxNetVideoMedia?.extractInstagramAssetId;
      const leftAssetId = typeof extractAssetId === "function" ? extractAssetId(left) : "";
      const rightAssetId = typeof extractAssetId === "function" ? extractAssetId(right) : "";
      if (leftAssetId !== rightAssetId) return false;
      left.search = "";
      right.search = "";
    }
    return left.href === right.href;
  } catch {
    return false;
  }
}

function retrySelectedSourceRegistration(overlay) {
  const source = overlay.availableSources.find((item) => item.url === overlay.quality.value);
  if (!source || source.registered || source.pending) return;
  if (/selected video format is no longer available/i.test(overlay.message)) {
    overlay.message = "";
  }
  source.pending = true;
  source.registrationError = "";
  updateSelector(overlay);
  void sendCandidate(source.url, {
    mimeType: `video/${source.mediaType}`,
    width: source.width,
    height: source.height,
    fromPlayer: true,
  });
  Object.assign(source, registrationState(source.url));
  updateSelector(overlay);
}

function updateQualityStatus(overlay) {
  const source = overlay.availableSources.find((item) => item.url === overlay.quality.value);
  if (source?.pending) {
    overlay.status.textContent = "Waiting for FluxNet to confirm this source. Your selection is saved.";
    return;
  }
  if (source && !source.registered) {
    overlay.status.textContent = source.registrationError
      ? `FluxNet could not confirm this source: ${source.registrationError}. Reopen the selector to retry.`
      : "This video source must be confirmed by FluxNet before download.";
    return;
  }
  if (source?.mediaType === "hls") {
    overlay.status.textContent = "Finite unencrypted HLS fMP4 selected. FluxNet downloads its declared initialization and media segments.";
    return;
  }
  if (overlay.format?.value === "website-video:flac"
    || overlay.format?.value === "website-video:wav"
    || overlay.format?.value === "website-video:mp3-320") {
    overlay.status.textContent = "Source audio is already compressed; this format preserves it without further loss.";
    return;
  }
  if (!source?.height) {
    overlay.status.textContent = "Resolution is unavailable; only the original source can be downloaded. No conversion.";
  } else if (source.height === 1080) {
    overlay.status.textContent = "1080p is available. The original source will be downloaded without conversion.";
  } else {
    overlay.status.textContent = `1080p is unavailable. The original ${source.height}p source is available; no conversion.`;
  }
}

function closeOverlayDropdowns(overlay, returnFocus = false) {
  if (!overlay) return false;
  let closedAny = false;
  for (const el of [overlay.quality, overlay.format]) {
    if (el && typeof el._closeDropdown === "function" && el._isDropdownOpen?.()) {
      el._closeDropdown(returnFocus);
      closedAny = true;
    }
  }
  return closedAny;
}

function renderCustomOverlayDropdown(root, groups, selectedValue, onChange, overlay) {
  if (!root) return;
  // Legacy FakeNode fallback for minimal unit-test harnesses without real DOM classList/setAttribute
  if (root.tagName === "SELECT" || typeof root.classList?.add !== "function") {
    root.replaceChildren();
    for (const group of groups) {
      const target = group.label && typeof document.createElement === "function"
        ? (() => {
            const og = document.createElement("optgroup");
            og.label = group.label;
            root.append(og);
            return og;
          })()
        : root;
      for (const opt of group.options) {
        const option = document.createElement("option");
        option.value = opt.value;
        option.textContent = opt.hint ? `${opt.label} ${opt.hint}` : opt.label;
        if (opt.disabled) option.disabled = true;
        target.append(option);
      }
    }
    root.value = selectedValue;
    root.onchange = onChange;
    return;
  }

  const flat = groups.flatMap((g) => g.options);
  const current = flat.find((o) => o.value === selectedValue) || flat.find((o) => !o.disabled) || flat[0] || null;
  root.value = current ? current.value : selectedValue;
  root.onchange = onChange;

  const isOpenBefore = root._isDropdownOpen?.() === true;
  root.replaceChildren();

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "fn-dd-trigger";
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  const menuId = `fn-dd-${Math.random().toString(36).slice(2, 9)}`;
  trigger.setAttribute("aria-controls", menuId);
  trigger.disabled = flat.length === 0 || flat.every((o) => o.disabled);

  const triggerLabel = document.createElement("span");
  triggerLabel.className = "fn-dd-trigger-label";
  triggerLabel.textContent = current ? current.label : "Unavailable";
  const chevron = document.createElement("span");
  chevron.className = "fn-dd-chevron";
  chevron.setAttribute("aria-hidden", "true");
  chevron.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
  trigger.append(triggerLabel, chevron);

  const menu = document.createElement("div");
  menu.id = menuId;
  menu.className = "fn-dd-menu";
  menu.setAttribute("role", "listbox");
  menu.hidden = true;

  let activeIdx = flat.findIndex((o) => o.value === root.value && !o.disabled);
  if (activeIdx < 0) activeIdx = flat.findIndex((o) => !o.disabled);

  const optionEls = [];
  let runningIdx = -1;
  for (const group of groups) {
    const groupEl = document.createElement("div");
    groupEl.className = "fn-dd-group";
    groupEl.setAttribute("role", "group");
    if (group.label) {
      const header = document.createElement("div");
      header.className = "fn-dd-group-label";
      header.textContent = group.label;
      groupEl.append(header);
    }
    for (const opt of group.options) {
      runningIdx += 1;
      const idx = runningIdx;
      const row = document.createElement("div");
      row.className = "fn-dd-option";
      row.setAttribute("role", "option");
      const isSelected = opt.value === root.value;
      row.setAttribute("aria-selected", isSelected ? "true" : "false");
      if (isSelected) row.classList.add("is-selected");
      if (opt.disabled) {
        row.setAttribute("aria-disabled", "true");
        row.classList.add("is-disabled");
      }
      const main = document.createElement("span");
      main.className = "fn-dd-opt-main";
      const lbl = document.createElement("span");
      lbl.className = "fn-dd-opt-label";
      lbl.textContent = opt.label;
      main.append(lbl);
      if (opt.hint) {
        const hint = document.createElement("span");
        hint.className = "fn-dd-opt-hint";
        hint.textContent = opt.hint;
        main.append(hint);
      }
      const right = document.createElement("span");
      right.className = "fn-dd-opt-right";
      if (opt.meta) {
        const meta = document.createElement("span");
        meta.className = "fn-dd-opt-meta";
        meta.textContent = opt.meta;
        right.append(meta);
      }
      if (isSelected) {
        const check = document.createElement("span");
        check.className = "fn-dd-check";
        check.setAttribute("aria-hidden", "true");
        check.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;
        right.append(check);
      }
      row.append(main, right);
      row.addEventListener("mouseenter", () => {
        if (opt.disabled) return;
        setActive(idx);
      });
      row.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      row.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (opt.disabled) return;
        selectItem(opt);
      });
      optionEls.push({ el: row, opt });
      groupEl.append(row);
    }
    menu.append(groupEl);
  }

  function setActive(nextIdx) {
    activeIdx = nextIdx;
    for (let i = 0; i < optionEls.length; i++) {
      optionEls[i].el.classList.toggle("is-active", i === activeIdx);
    }
    if (activeIdx >= 0 && optionEls[activeIdx]?.el?.scrollIntoView) {
      try { optionEls[activeIdx].el.scrollIntoView({ block: "nearest" }); } catch { /* ignore */ }
    }
  }

  function positionMenu() {
    if (menu.hidden || typeof trigger.getBoundingClientRect !== "function") return;
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const gap = 4;
    const vw = typeof innerWidth === "number" && innerWidth > 0 ? innerWidth : 1280;
    const vh = typeof innerHeight === "number" && innerHeight > 0 ? innerHeight : 800;
    const spaceBelow = vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openUp = spaceBelow < 150 && spaceAbove > spaceBelow;
    const maxH = Math.max(100, Math.min(240, openUp ? spaceAbove : spaceBelow));
    const width = Math.min(Math.max(rect.width, 206), vw - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin));
    menu.style.width = `${Math.round(width)}px`;
    menu.style.left = `${Math.round(left)}px`;
    menu.style.maxHeight = `${Math.round(maxH)}px`;
    if (openUp) {
      menu.style.top = "";
      menu.style.bottom = `${Math.round(vh - rect.top + gap)}px`;
      menu.classList.add("is-top");
      menu.classList.remove("is-bottom");
    } else {
      menu.style.bottom = "";
      menu.style.top = `${Math.round(rect.bottom + gap)}px`;
      menu.classList.add("is-bottom");
      menu.classList.remove("is-top");
    }
  }

  function openDropdown() {
    if (trigger.disabled) return;
    closeOverlayDropdowns(overlay, false);
    menu.hidden = false;
    root.classList.add("is-open");
    trigger.setAttribute("aria-expanded", "true");
    positionMenu();
    setActive(activeIdx);
  }

  function closeDropdown(returnFocus = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    root.classList.remove("is-open");
    trigger.setAttribute("aria-expanded", "false");
    if (returnFocus && typeof trigger.focus === "function") {
      try { trigger.focus(); } catch { /* ignore */ }
    }
  }

  function selectItem(opt) {
    const changed = root.value !== opt.value;
    root.value = opt.value;
    triggerLabel.textContent = opt.label;
    closeDropdown(true);
    if (changed && typeof root.onchange === "function") {
      root.onchange();
    }
  }

  function moveActive(delta) {
    if (!optionEls.length) return;
    let idx = activeIdx;
    for (let step = 0; step < optionEls.length; step++) {
      idx = (idx + delta + optionEls.length) % optionEls.length;
      if (!optionEls[idx].opt.disabled) {
        setActive(idx);
        return;
      }
    }
  }

  trigger.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  trigger.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (menu.hidden) openDropdown();
    else closeDropdown(false);
  });
  trigger.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      ev.stopPropagation();
      if (menu.hidden) openDropdown();
      else moveActive(1);
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      ev.stopPropagation();
      if (menu.hidden) openDropdown();
      else moveActive(-1);
    } else if (ev.key === "Home" && !menu.hidden) {
      ev.preventDefault();
      ev.stopPropagation();
      const first = optionEls.findIndex((e) => !e.opt.disabled);
      if (first >= 0) setActive(first);
    } else if (ev.key === "End" && !menu.hidden) {
      ev.preventDefault();
      ev.stopPropagation();
      for (let i = optionEls.length - 1; i >= 0; i--) {
        if (!optionEls[i].opt.disabled) { setActive(i); break; }
      }
    } else if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      ev.stopPropagation();
      if (menu.hidden) openDropdown();
      else if (activeIdx >= 0 && optionEls[activeIdx] && !optionEls[activeIdx].opt.disabled) {
        selectItem(optionEls[activeIdx].opt);
      } else {
        closeDropdown(true);
      }
    } else if (ev.key === "Escape" && !menu.hidden) {
      ev.preventDefault();
      ev.stopPropagation();
      closeDropdown(true);
    }
  });

  root._openDropdown = openDropdown;
  root._closeDropdown = closeDropdown;
  root._isDropdownOpen = () => !menu.hidden;
  root._positionDropdown = positionMenu;
  root.append(trigger, menu);
  if (isOpenBefore) openDropdown();
}

function updateSelector(overlay) {
  const { quality, format, status, download } = overlay;
  const requestedFormat = format.value;
  const requestedUrl = quality.value;
  const classified = overlay.websiteVideo
    ? { url: overlay.url, mediaType: "website-video", downloadable: true }
    : classifyMediaUrl(overlay.url, overlay.mimeType);
  const videoOnly = !overlay.websiteVideo && (overlay.trackKind === "video-only"
    || isConfirmedInstagramVideoOnlyUrl(overlay.url, overlay.trackKind));
  const hasExplicitActionableSources = overlay.availableSources.some((source) => (
    source.mediaType === "website-video" || source.mediaType === "video-only"
  ));
  const downloadable = hasExplicitActionableSources
    || (!videoOnly && (classified?.downloadable
      || (classified?.mediaType === "hls" && Boolean(overlay.hlsPlaylist))));

  if (downloadable) {
    const sources = overlay.availableSources.length
      ? overlay.availableSources
      : [{ url: overlay.url, mediaType: classified.mediaType, width: overlay.width, height: overlay.height, registered: overlay.websiteVideo === true }];
    const availableFormats = [...new Set(sources.map((source) => source.mediaType))];
    const websiteSource = sources.find((source) => source.mediaType === "website-video");
    const websiteHeight = websiteSource?.height || overlay.height || overlay.video?.videoHeight || null;
    const qualityChoices = availableFormats.includes("website-video")
      && typeof globalThis.FluxNetVideoSources?.buildQualityChoices === "function"
      ? globalThis.FluxNetVideoSources.buildQualityChoices(websiteHeight)
      : [];
    const formatOptionValues = [];
    const formatGroups = [];
    for (const mediaType of availableFormats) {
      if (mediaType === "website-video" && qualityChoices.length) {
        const videoChoices = qualityChoices.filter((c) => c.group !== "audio");
        const audioChoices = qualityChoices.filter((c) => c.group === "audio");
        const mapChoice = (choice) => {
          if (!choice.disabled) formatOptionValues.push(choice.value);
          // Split "(Source is 640p)" or "(Source)" into clean label + muted hint
          const sourceMatch = typeof choice.label === "string"
            ? choice.label.match(/^(.*?)(\s*\(Source(?: is \d+p)?\))$/)
            : null;
          if (sourceMatch) {
            return { value: choice.value, label: sourceMatch[1].trim(), hint: sourceMatch[2].trim(), disabled: Boolean(choice.disabled) };
          }
          return {
            value: choice.value,
            label: choice.label,
            hint: choice.hint || "",
            disabled: Boolean(choice.disabled),
          };
        };
        if (audioChoices.length) {
          formatGroups.push({ label: "Video", options: videoChoices.map(mapChoice) });
          formatGroups.push({ label: "Audio", options: audioChoices.map(mapChoice) });
        } else {
          formatGroups.push({ label: "", options: qualityChoices.map(mapChoice) });
        }
        continue;
      }
      formatGroups.push({
        label: "",
        options: [{
          value: mediaType,
          label: mediaType === "website-video"
            ? "Video — Best available"
            : mediaType === "video-only"
              ? "MP4 (video only)"
              : mediaType.toUpperCase(),
        }],
      });
      formatOptionValues.push(mediaType);
    }
    const firstEnabledChoice = qualityChoices.find((choice) => !choice.disabled) || qualityChoices[0];
    const preferredFormatVal = preferredQuality && preferredQuality !== "always-ask"
      ? `website-video:${preferredQuality}`
      : null;
    const nextFormatVal = formatOptionValues.includes(requestedFormat)
      ? requestedFormat
      : (preferredFormatVal && formatOptionValues.includes(preferredFormatVal))
        ? preferredFormatVal
        : firstEnabledChoice
          ? firstEnabledChoice.value
          : availableFormats.includes("website-video")
            ? "website-video"
            : availableFormats.includes("mp4") ? "mp4" : availableFormats[0];
    renderCustomOverlayDropdown(
      format,
      formatGroups,
      nextFormatVal,
      () => {
        if (preferredQuality !== "always-ask" && typeof format.value === "string" && format.value.startsWith("website-video:")) {
          const chosen = format.value.slice("website-video:".length);
          if (chosen) {
            preferredQuality = chosen;
            try { void chrome?.storage?.local?.set?.({ fluxnetPreferredQuality: chosen }); } catch { /* ignore */ }
          }
        }
        updateSelector(overlay);
        updateQualityStatus(overlay);
      },
      overlay,
    );

    const effectiveFormatType = format.value.startsWith("website-video:")
      ? "website-video"
      : format.value;
    const formatSources = sources.filter((source) => source.mediaType === effectiveFormatType);
    const uniqueSources = [...new Map(formatSources.map((source) => [
      `${source.width || ""}x${source.height || ""}:${source.url}`,
      source,
    ])).values()];
    const selectedSource = uniqueSources.find((source) => source.url === requestedUrl)
      || uniqueSources.find((source) => source.height === 1080)
      || uniqueSources.find((source) => source.url === overlay.url)
      || uniqueSources[0];
    renderCustomOverlayDropdown(
      quality,
      [{
        label: "",
        options: uniqueSources.map((source, index) => ({
          value: source.url,
          label: globalThis.FluxNetVideoSources.videoSourceLabel(source, index, uniqueSources.length),
        })),
      }],
      selectedSource ? selectedSource.url : "",
      () => {
        const selected = uniqueSources.find((source) => source.url === quality.value);
        download.disabled = !globalThis.FluxNetVideoSources.canDownloadVideoSource(selected, overlay.downloadStarted);
        updateQualityStatus(overlay);
      },
      overlay,
    );
    const selected = uniqueSources.find((source) => source.url === quality.value);
    download.disabled = !globalThis.FluxNetVideoSources.canDownloadVideoSource(selected, overlay.downloadStarted);
    if (!overlay.message) updateQualityStatus(overlay);
    else status.textContent = overlay.message;
    syncContentDomDiag("selector-downloadable");
    return;
  }

  const variants = Array.isArray(overlay.manifestVariants) ? overlay.manifestVariants : [];
  const qualityOpts = variants.length
    ? variants.map((variant) => ({
        value: "manifest",
        label: `${qualityLabel(variant.width, variant.height)} · ${classified?.mediaType.toUpperCase() || "STREAM"} (unavailable)`,
        disabled: true,
      }))
    : [{ value: "", label: "No variant resolutions reported", disabled: true }];
  renderCustomOverlayDropdown(quality, [{ label: "", options: qualityOpts }], "", null, overlay);
  renderCustomOverlayDropdown(
    format,
    [{
      label: "",
      options: [{
        value: classified?.mediaType || "unsupported",
        label: `${classified?.mediaType.toUpperCase() || "STREAM"} · unavailable`,
        disabled: true,
      }],
    }],
    classified?.mediaType || "unsupported",
    null,
    overlay,
  );
  download.disabled = true;
  if (videoOnly && !overlay.message) {
    overlay.message = "Instagram supplied a video-only DASH stream without audio; complete video download is unavailable.";
  }
  if (overlay.message) {
    status.textContent = overlay.message;
  } else {
    status.textContent = variants.length
      ? `${variants.length} variant(s) found. Segment merging is unavailable; no download was started.`
      : "Manifest detected; no downloadable video variant is available.";
  }
  syncContentDomDiag("selector-unavailable");
}

const OVERLAY_BUTTON_SIZE = 28;
const OVERLAY_EDGE_PADDING = 8;

function resolveOverlayContainer(video) {
  const parent = video?.parentElement;
  if (!parent || parent === document.body || parent === document.documentElement) {
    return null;
  }
  // Part 43: Walk up past inner low-z-index stacking-context wrappers (e.g. .html5-video-container
  // with z-index:10) to the video's own player wrapper (e.g. .html5-video-player) while staying
  // strictly bounded to the video's frame so sibling player overlays never swallow clicks.
  let best = parent;
  const videoRect = typeof video.getBoundingClientRect === "function"
    ? video.getBoundingClientRect()
    : null;
  if (videoRect && videoRect.width >= 80 && videoRect.height >= 50) {
    let cur = parent.parentElement;
    for (let depth = 0; depth < 4 && cur && cur !== document.body && cur !== document.documentElement; depth += 1) {
      if (typeof cur.getBoundingClientRect === "function") {
        const cr = cur.getBoundingClientRect();
        const fitsVideoFrame = cr.width >= videoRect.width - 8
          && cr.height >= videoRect.height - 8
          && cr.width <= videoRect.width * 1.15 + 24
          && cr.height <= videoRect.height * 1.2 + 48;
        if (fitsVideoFrame) {
          best = cur;
        } else {
          break;
        }
      } else {
        break;
      }
      cur = cur.parentElement;
    }
  }
  if (typeof getComputedStyle === "function") {
    try {
      const pos = getComputedStyle(best).position;
      if (!pos || pos === "static") {
        best.style.position = "relative";
      }
    } catch {
      // ignore computed style errors
    }
  } else if (best.style && !best.style.position) {
    best.style.position = "relative";
  }
  return best;
}

const OVERLAY_CONTROL_GAP = 6;
const OVERLAY_COLLISION_MARGIN = 2;
const OVERLAY_Z_INDEX = 2147483640;
const OVERLAY_LAYOUT_CHANGE_PX = 24;
const PLAYER_CONTROL_SELECTOR = [
  "button",
  '[role="button"]',
  '[role="menuitem"]',
  'a[role="button"]',
  ".ytp-button",
  '[tabindex="0"]',
  '[aria-label*="More" i]',
  '[aria-label*="Option" i]',
  '[aria-label*="Menu" i]',
  '[aria-label*="Search" i]',
  '[aria-label*="Back" i]',
  '[aria-label*="Close" i]',
  '[aria-label*="Mute" i]',
  '[aria-label*="Unmute" i]',
  '[aria-label*="Audio" i]',
  '[aria-label*="Setting" i]',
  "svg",
].join(", ");

let lastPointerPos = null;
const playerChromeObservers = new Map();
let activeOpenOverlay = null;

function onPopupOutsidePointerDown(event) {
  if (instanceDisposed || !activeOpenOverlay) return;
  const path = typeof event?.composedPath === "function" ? event.composedPath() : [];
  if (path.includes(activeOpenOverlay.host)) return;
  closeOverlayPanel(activeOpenOverlay);
}

function onPopupEscapeKey(event) {
  if (instanceDisposed || !activeOpenOverlay) return;
  if (event?.key === "Escape") {
    if (closeOverlayDropdowns(activeOpenOverlay, true)) {
      event.preventDefault?.();
      event.stopPropagation?.();
      return;
    }
    closeOverlayPanel(activeOpenOverlay);
  }
}

function closeOverlayPanel(overlay) {
  if (!overlay) return;
  closeOverlayDropdowns(overlay, false);
  if (overlay.panel) overlay.panel.hidden = true;
  overlay.pointerOverIcon = false;
  if (activeOpenOverlay === overlay) {
    activeOpenOverlay = null;
    try { document.removeEventListener("pointerdown", onPopupOutsidePointerDown, true); } catch { /* ignore */ }
    try { document.removeEventListener("keydown", onPopupEscapeKey, true); } catch { /* ignore */ }
  }
}

function triggerPreDiscoveryForOverlay(overlay) {
  if (instanceDisposed || !overlay) return;
  const selected = overlay.availableSources?.find((item) => item.url === overlay.quality?.value)
    || overlay.availableSources?.[0];
  const candidateUrl = selected?.mediaType === "website-video"
    ? selected.url
    : (overlay.websiteVideo ? overlay.url : null);
  if (!candidateUrl || !/^https?:\/\//i.test(candidateUrl)) return;
  try {
    void chrome.runtime.sendMessage({
      type: "fluxnet:pre-discover",
      url: candidateUrl,
      pageTitle: document.title || "",
    }).catch((error) => {
      if (isExtensionContextInvalidated(error)) teardownInstance();
    });
  } catch (error) {
    if (isExtensionContextInvalidated(error)) teardownInstance();
  }
}

const PANEL_VIEWPORT_MARGIN = 8;
const PANEL_ICON_GAP = 6;
const PANEL_DEFAULT_WIDTH = 230;
const PANEL_DEFAULT_HEIGHT = 210;

function computePanelViewportPosition(
  iconRect,
  panelSize = {},
  viewport = {},
  margin = PANEL_VIEWPORT_MARGIN,
  gap = PANEL_ICON_GAP,
) {
  const vw = Number.isFinite(viewport.width) && viewport.width > 0
    ? viewport.width
    : (typeof innerWidth === "number" && innerWidth > 0 ? innerWidth : 1280);
  const vh = Number.isFinite(viewport.height) && viewport.height > 0
    ? viewport.height
    : (typeof innerHeight === "number" && innerHeight > 0 ? innerHeight : 800);
  const pw = Number.isFinite(panelSize.width) && panelSize.width > 0 ? panelSize.width : PANEL_DEFAULT_WIDTH;
  const ph = Number.isFinite(panelSize.height) && panelSize.height > 0 ? panelSize.height : PANEL_DEFAULT_HEIGHT;

  // Horizontal: default right-aligned to icon; flip right if near left edge, flip left if near right edge
  let left = iconRect.right - pw;
  if (left < margin) {
    left = iconRect.left;
  }
  if (left + pw > vw - margin) {
    left = iconRect.right - pw;
  }
  left = Math.max(margin, Math.min(vw - pw - margin, left));

  // Vertical: default below icon; flip upward if near bottom edge
  let top = iconRect.bottom + gap;
  if (top + ph > vh - margin) {
    top = iconRect.top - ph - gap;
  }
  top = Math.max(margin, Math.min(vh - ph - margin, top));

  return { left: Math.round(left), top: Math.round(top) };
}

function positionOpenPanel(overlay) {
  if (!overlay?.panel || overlay.panel.hidden) return;
  const anchor = overlay.toggle || overlay.host;
  if (!anchor || typeof anchor.getBoundingClientRect !== "function") return;
  const iconRect = anchor.getBoundingClientRect();
  const panelRect = typeof overlay.panel.getBoundingClientRect === "function"
    ? overlay.panel.getBoundingClientRect()
    : { width: PANEL_DEFAULT_WIDTH, height: PANEL_DEFAULT_HEIGHT };
  const pos = computePanelViewportPosition(
    iconRect,
    { width: panelRect.width || PANEL_DEFAULT_WIDTH, height: panelRect.height || PANEL_DEFAULT_HEIGHT },
    { width: innerWidth, height: innerHeight },
  );
  overlay.panel.style.left = `${pos.left}px`;
  overlay.panel.style.top = `${pos.top}px`;
  overlay.quality?._positionDropdown?.();
  overlay.format?._positionDropdown?.();
}

function openOverlayPanel(overlay) {
  if (instanceDisposed || !overlay || !overlay.panel) return;
  if (activeOpenOverlay && activeOpenOverlay !== overlay) {
    closeOverlayPanel(activeOpenOverlay);
  }
  overlay.panel.hidden = false;
  positionOpenPanel(overlay);
  if (activeOpenOverlay !== overlay) {
    activeOpenOverlay = overlay;
    try { document.addEventListener("pointerdown", onPopupOutsidePointerDown, true); } catch { /* ignore */ }
    try { document.addEventListener("keydown", onPopupEscapeKey, true); } catch { /* ignore */ }
  }
  retrySelectedSourceRegistration(overlay);
  triggerPreDiscoveryForOverlay(overlay);
}

function rectsOverlap(ax, ay, aSize, b, margin = OVERLAY_COLLISION_MARGIN) {
  return (
    ax < b.right + margin
    && ax + aSize > b.left - margin
    && ay < b.bottom + margin
    && ay + aSize > b.top - margin
  );
}

function isPointerInsideRect(rect, pointer = lastPointerPos) {
  if (!pointer || !rect) return false;
  return (
    pointer.x >= rect.left
    && pointer.x <= rect.right
    && pointer.y >= rect.top
    && pointer.y <= rect.bottom
  );
}

function computeOverlayViewportPosition(videoRect, controlRects, size = OVERLAY_BUTTON_SIZE, pad = OVERLAY_EDGE_PADDING, gap = OVERLAY_CONTROL_GAP) {
  const minX = videoRect.left + pad;
  const maxX = Math.max(minX, videoRect.right - size - pad);
  const minY = videoRect.top + pad;
  const maxY = Math.max(minY, videoRect.bottom - size - pad);

  const controls = Array.isArray(controlRects) ? controlRects : [];
  const blockingAt = (x, y) => controls.filter((c) => rectsOverlap(x, y, size, c));

  // 1. Prefer top-right corner if completely clear of all controls
  if (blockingAt(maxX, minY).length === 0) {
    return { left: maxX, top: minY };
  }

  // 2. Shift left along top edge beside the blocking top-right controls (never landing on top-left controls)
  let x = maxX;
  for (let steps = 0; steps < 16; steps += 1) {
    const hits = blockingAt(x, minY);
    if (hits.length === 0) {
      return { left: x, top: minY };
    }
    const leftmostHit = Math.min(...hits.map((c) => c.left));
    x = leftmostHit - size - gap;
    if (x < minX) break;
  }

  // 3. Try top-left corner ONLY if clear of top-left controls (e.g. Search / Back)
  if (blockingAt(minX, minY).length === 0) {
    return { left: minX, top: minY };
  }

  // 4. Shift right from top-left to find a genuinely free gap along the top edge
  x = minX;
  for (let steps = 0; steps < 16; steps += 1) {
    const hits = blockingAt(x, minY);
    if (hits.length === 0) {
      return { left: x, top: minY };
    }
    const rightmostHit = Math.max(...hits.map((c) => c.right));
    x = rightmostHit + gap;
    if (x > maxX) break;
  }

  // 5. Entire top edge is occupied (e.g. controls on both top-left and top-right in a narrow Reel) —
  // drop just below the top-strip controls and pick the first non-overlapping spot (right, shifted-left, or left).
  const topControls = controls.filter((c) => c.top < minY + size + gap);
  if (topControls.length > 0) {
    const belowY = Math.min(maxY, Math.max(...topControls.map((c) => c.bottom)) + gap);
    if (blockingAt(maxX, belowY).length === 0) {
      return { left: maxX, top: belowY };
    }
    let bx = maxX;
    for (let steps = 0; steps < 12; steps += 1) {
      const hits = blockingAt(bx, belowY);
      if (hits.length === 0) return { left: bx, top: belowY };
      bx = Math.min(...hits.map((c) => c.left)) - size - gap;
      if (bx < minX) break;
    }
    if (blockingAt(minX, belowY).length === 0) {
      return { left: minX, top: belowY };
    }
  }

  // 6. Clamped fallback strictly inside video frame
  return { left: maxX, top: minY };
}

function resolveStableOverlayPosition(overlay, videoRect, controlRects, options = {}) {
  const size = options.size ?? OVERLAY_BUTTON_SIZE;
  const pad = options.pad ?? OVERLAY_EDGE_PADDING;
  const gap = options.gap ?? OVERLAY_CONTROL_GAP;

  const controls = Array.isArray(controlRects) ? controlRects : [];
  const minRelX = pad;
  const maxRelX = Math.max(minRelX, videoRect.width - size - pad);
  const minRelY = pad;
  const maxRelY = Math.max(minRelY, videoRect.height - size - pad);

  const layoutChanged = Boolean(
    overlay?.lastVideoSize
    && (Math.abs(overlay.lastVideoSize.width - videoRect.width) > OVERLAY_LAYOUT_CHANGE_PX
      || Math.abs(overlay.lastVideoSize.height - videoRect.height) > OVERLAY_LAYOUT_CHANGE_PX),
  );

  if (overlay && overlay.placedRel) {
    const curRelX = Math.min(maxRelX, Math.max(minRelX, overlay.placedRel.left));
    const curRelY = Math.min(maxRelY, Math.max(minRelY, overlay.placedRel.top));
    const curAbsX = videoRect.left + curRelX;
    const curAbsY = videoRect.top + curRelY;

    // Never move while the pointer is resting on the icon itself or while its popup is open.
    const iconRect = { left: curAbsX, top: curAbsY, right: curAbsX + size, bottom: curAbsY + size };
    const pointerOnIcon = options.pointerOnIcon ?? Boolean(overlay.pointerOverIcon || isPointerInsideRect(iconRect));
    const popupOpen = options.popupOpen ?? Boolean(overlay.panel && overlay.panel.hidden === false);
    if ((pointerOnIcon || popupOpen) && !layoutChanged) {
      return { left: curAbsX, top: curAbsY };
    }

    // Sticky placement: once settled in a free spot, NEVER move back just because controls hid
    // or the preferred corner became clear. Only move if a visible control actually overlaps the
    // current spot or the video layout itself resized.
    const curBlocked = controls.some((c) => rectsOverlap(curAbsX, curAbsY, size, c));
    if (!curBlocked && !layoutChanged) {
      return { left: curAbsX, top: curAbsY };
    }
  }

  const next = computeOverlayViewportPosition(videoRect, controls, size, pad, gap);
  if (overlay) {
    overlay.placedRel = {
      left: Math.min(maxRelX, Math.max(minRelX, next.left - videoRect.left)),
      top: Math.min(maxRelY, Math.max(minRelY, next.top - videoRect.top)),
    };
    overlay.lastVideoSize = { width: videoRect.width, height: videoRect.height };
  }
  return next;
}

function findPlayerChromeRoot(video, videoRect) {
  let root = video.parentElement;
  let best = root;
  const maxW = Math.max(videoRect.width * 1.6 + 80, videoRect.width + 160);
  const maxH = Math.max(videoRect.height * 1.6 + 80, videoRect.height + 160);
  for (let depth = 0; depth < 9 && root && root !== document.body && root !== document.documentElement; depth += 1) {
    if (typeof root.getBoundingClientRect === "function") {
      const r = root.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.width <= maxW && r.height <= maxH) {
        best = root;
      } else if (r.width > maxW * 1.5 || r.height > maxH * 1.5) {
        break;
      }
    }
    root = root.parentElement;
  }
  return best;
}

function isControlElementVisible(el) {
  if (!el || !el.isConnected || el.hidden) return false;
  if (typeof el.getAttribute === "function" && el.getAttribute("aria-hidden") === "true") {
    // Allow svg icons inside visible buttons, skip explicitly aria-hidden standalone nodes unless inside a button
    if (!el.closest?.('button, [role="button"], [role="menuitem"], [aria-label]')) return false;
  }
  if (typeof getComputedStyle === "function") {
    try {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
      const opacity = parseFloat(style.opacity);
      if (Number.isFinite(opacity) && opacity <= 0.05) return false;
      // Check ancestor containers (Facebook Reels & YouTube fade entire chrome wrappers via opacity: 0)
      let p = el.parentElement;
      for (let d = 0; d < 5 && p && p !== document.body; d += 1) {
        const ps = getComputedStyle(p);
        if (ps.display === "none" || ps.visibility === "hidden") return false;
        const po = parseFloat(ps.opacity);
        if (Number.isFinite(po) && po <= 0.05) return false;
        p = p.parentElement;
      }
    } catch {
      // ignore in minimal mock DOM
    }
  }
  return true;
}

function isLikelyControlElement(el, style) {
  if (!el) return false;
  if (el.matches?.('button, [role="button"], [role="menuitem"], a[role="button"], .ytp-button, [tabindex="0"]')) {
    return true;
  }
  const label = typeof el.getAttribute === "function" ? (el.getAttribute("aria-label") || "") : "";
  if (/(more|option|menu|search|back|close|mute|unmute|audio|setting)/i.test(label)) {
    return true;
  }
  if (style && style.cursor === "pointer") {
    return true;
  }
  if (el.tagName === "SVG" || el.tagName === "svg") {
    const parent = el.parentElement;
    if (parent && (parent.matches?.('[role="button"], button, a, [tabindex]') || (typeof getComputedStyle === "function" && getComputedStyle(parent)?.cursor === "pointer"))) {
      return true;
    }
  }
  return false;
}

function collectTopPlayerControls(video, videoRect) {
  const playerRoot = findPlayerChromeRoot(video, videoRect);
  if (!playerRoot) return [];
  const topBandBottom = videoRect.top + Math.min(112, videoRect.height * 0.45);
  const controls = [];
  const seen = new Set();

  const scanRoot = (rootNode) => {
    if (!rootNode || typeof rootNode.querySelectorAll !== "function") return;
    let nodes;
    try {
      nodes = rootNode.querySelectorAll(PLAYER_CONTROL_SELECTOR);
    } catch {
      return;
    }
    for (const el of nodes) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (el === video || el.closest?.('[data-fluxnet-video-overlay="true"]')) continue;
      if (!isControlElementVisible(el)) continue;
      if (typeof el.getBoundingClientRect !== "function") continue;
      const r = el.getBoundingClientRect();
      // Ignore collapsed nodes and huge full-player click-to-play overlays
      if (r.width < 8 || r.height < 8) continue;
      if (r.width > videoRect.width * 0.65 || r.height > videoRect.height * 0.45) continue;
      // Must intersect the video's horizontal span and upper control band (covers BOTH top-left and top-right)
      if (r.right <= videoRect.left || r.left >= videoRect.right) continue;
      if (r.bottom <= videoRect.top || r.top >= topBandBottom) continue;
      let style = null;
      if (typeof getComputedStyle === "function") {
        try { style = getComputedStyle(el); } catch { /* ignore */ }
      }
      if (!isLikelyControlElement(el, style)) continue;
      controls.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    }
    // Also check direct/shallow absolutely-positioned clickable elements in the top strip
    try {
      const divCandidates = rootNode.querySelectorAll("div, span, a");
      const maxCheck = Math.min(divCandidates.length, 120);
      for (let i = 0; i < maxCheck; i += 1) {
        const el = divCandidates[i];
        if (seen.has(el) || el === video || el.closest?.('[data-fluxnet-video-overlay="true"]')) continue;
        if (typeof el.getBoundingClientRect !== "function") continue;
        const r = el.getBoundingClientRect();
        if (r.width < 14 || r.height < 14 || r.width > 96 || r.height > 72) continue;
        if (r.right <= videoRect.left || r.left >= videoRect.right) continue;
        if (r.bottom <= videoRect.top || r.top >= topBandBottom) continue;
        if (!isControlElementVisible(el)) continue;
        let style = null;
        if (typeof getComputedStyle === "function") {
          try { style = getComputedStyle(el); } catch { /* ignore */ }
        }
        if (style && (style.cursor === "pointer" || style.position === "absolute" || style.position === "fixed") && isLikelyControlElement(el, style)) {
          seen.add(el);
          controls.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
        }
      }
    } catch {
      // ignore in minimal mock DOM
    }
  };

  scanRoot(playerRoot);
  // Also scan sibling overlay layers of playerRoot that overlap the video frame (e.g. Facebook Reels tile chrome)
  const grandParent = playerRoot.parentElement;
  if (grandParent && grandParent !== document.body && grandParent !== document.documentElement && grandParent.children) {
    for (const sibling of grandParent.children) {
      if (sibling === playerRoot || sibling.matches?.('[data-fluxnet-video-overlay="true"]')) continue;
      if (typeof sibling.getBoundingClientRect === "function") {
        const sr = sibling.getBoundingClientRect();
        if (sr.width <= 0 || sr.height <= 0) continue;
        if (sr.right <= videoRect.left || sr.left >= videoRect.right || sr.bottom <= videoRect.top || sr.top >= topBandBottom) continue;
      }
      scanRoot(sibling);
    }
  }

  return controls;
}

function ensurePlayerChromeObserver(video, videoRect) {
  if (instanceDisposed || typeof MutationObserver !== "function") return;
  const root = findPlayerChromeRoot(video, videoRect);
  const observeTarget = (root?.parentElement && root.parentElement !== document.body && root.parentElement !== document.documentElement)
    ? root.parentElement
    : root;
  if (!observeTarget || playerChromeObservers.has(observeTarget)) return;
  let debounceTimer = null;
  const observer = new MutationObserver(() => {
    if (instanceDisposed) return;
    if (debounceTimer !== null && typeof clearTimeout === "function") clearTimeout(debounceTimer);
    if (typeof setTimeout === "function") {
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        schedulePositionOverlays();
      }, 60);
    } else {
      schedulePositionOverlays();
    }
  });
  try {
    observer.observe(observeTarget, {
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "aria-hidden"],
      childList: true,
      subtree: true,
    });
    playerChromeObservers.set(observeTarget, { observer, clearTimer: () => { if (debounceTimer !== null && typeof clearTimeout === "function") clearTimeout(debounceTimer); } });
  } catch {
    // ignore in minimal mock DOM
  }
}

const NON_PLAYER_OVERLAY_ROLES = new Set([
  "dialog",
  "alertdialog",
  "menu",
  "menubar",
  "listbox",
  "tooltip",
  "complementary",
  "banner",
  "navigation",
]);

function getParentNodeOrHost(node) {
  if (!node) return null;
  if (node.parentElement) return node.parentElement;
  const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
  if (root && root !== node && root.host) return root.host;
  return null;
}

function nodeContains(ancestor, descendant) {
  if (!ancestor || !descendant) return false;
  if (ancestor === descendant) return true;
  if (typeof ancestor.contains === "function") {
    try {
      if (ancestor.contains(descendant)) return true;
    } catch {
      // fall through to parent walk
    }
  }
  let cur = getParentNodeOrHost(descendant);
  for (let depth = 0; depth < 64 && cur; depth += 1) {
    if (cur === ancestor) return true;
    cur = getParentNodeOrHost(cur);
  }
  return false;
}

function isOverlayHostElement(el, host) {
  if (!el) return false;
  if (host && (el === host || el.getRootNode?.()?.host === host || host.contains?.(el) === true)) {
    return true;
  }
  if (el.dataset?.fluxnetVideoOverlay === "true") return true;
  if (typeof el.closest === "function") {
    try {
      if (el.closest('[data-fluxnet-video-overlay="true"]')) return true;
    } catch {
      // ignore in mock DOM
    }
  }
  return false;
}

function isPointClippedByAncestors(video, cx, cy) {
  if (!video || typeof getComputedStyle !== "function") return false;
  let cur = video;
  for (let depth = 0; depth < 24 && cur && cur !== document.body && cur !== document.documentElement; depth += 1) {
    try {
      const style = getComputedStyle(cur);
      if (style) {
        if (style.display === "none" || style.visibility === "hidden") return true;
        const opacity = parseFloat(style.opacity);
        if (Number.isFinite(opacity) && opacity <= 0.05) return true;
        if (cur !== video && typeof cur.getBoundingClientRect === "function") {
          const ox = style.overflowX || style.overflow || "";
          const oy = style.overflowY || style.overflow || "";
          const clipsX = ox === "hidden" || ox === "clip" || ox === "scroll" || ox === "auto";
          const clipsY = oy === "hidden" || oy === "clip" || oy === "scroll" || oy === "auto";
          if (clipsX || clipsY) {
            const r = cur.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return true;
            if (clipsX && (cx < r.left || cx > r.right)) return true;
            if (clipsY && (cy < r.top || cy > r.bottom)) return true;
          }
        }
      }
    } catch {
      // ignore in minimal mock DOM
    }
    cur = getParentNodeOrHost(cur);
  }
  return false;
}

function hasNonPlayerOverlayAncestor(el, video) {
  let cur = el;
  for (let depth = 0; depth < 32 && cur && cur !== document.body && cur !== document.documentElement; depth += 1) {
    if (cur === video || nodeContains(cur, video)) return false;
    if (cur.tagName === "VIDEO" && cur !== video) return true;
    if (typeof cur.getAttribute === "function") {
      try {
        const role = String(cur.getAttribute("role") || "").trim().toLowerCase();
        if (role && NON_PLAYER_OVERLAY_ROLES.has(role)) return true;
        if (String(cur.getAttribute("aria-modal") || "").trim().toLowerCase() === "true") return true;
      } catch {
        // ignore in mock DOM
      }
    }
    if (typeof getComputedStyle === "function") {
      try {
        const style = getComputedStyle(cur);
        if (style && (style.position === "fixed" || style.position === "sticky")) {
          return true;
        }
      } catch {
        // ignore in mock DOM
      }
    }
    cur = getParentNodeOrHost(cur);
  }
  return false;
}

function isPlayerInternalElement(el, video, videoRect, playerRoot = null) {
  if (!el || !video) return false;
  if (el === video || nodeContains(video, el)) return true;
  if (el === document.body || el === document.documentElement) return false;
  if (hasNonPlayerOverlayAncestor(el, video)) return false;

  const root = playerRoot || findPlayerChromeRoot(video, videoRect);
  if (!root || root === document.body || root === document.documentElement) {
    return false;
  }
  if (nodeContains(root, el)) return true;

  const grandParent = getParentNodeOrHost(root);
  if (grandParent && grandParent !== document.body && grandParent !== document.documentElement && nodeContains(grandParent, el)) {
    let sibling = el;
    for (let depth = 0; depth < 32 && sibling; depth += 1) {
      const parent = getParentNodeOrHost(sibling);
      if (parent === grandParent) break;
      sibling = parent;
    }
    if (sibling && sibling !== root && typeof sibling.getBoundingClientRect === "function") {
      try {
        const sr = sibling.getBoundingClientRect();
        const overlapsVideo = sr.width > 0 && sr.height > 0
          && sr.right > videoRect.left && sr.left < videoRect.right
          && sr.bottom > videoRect.top && sr.top < videoRect.bottom;
        const boundedToPlayer = sr.width <= videoRect.width * 1.4 + 80
          && sr.height <= videoRect.height * 1.4 + 80
          && sr.left >= videoRect.left - 80
          && sr.right <= videoRect.right + 80
          && sr.top >= videoRect.top - 80
          && sr.bottom <= videoRect.bottom + 80;
        if (overlapsVideo && boundedToPlayer) return true;
      } catch {
        // ignore
      }
    }
  }
  return false;
}

function hitTestOverlayPoint(cx, cy, overlay) {
  if (typeof document.elementsFromPoint === "function") {
    const stack = document.elementsFromPoint(cx, cy) || [];
    const hostReceivedHit = !overlay.host.hidden && stack.length > 0 && isOverlayHostElement(stack[0], overlay.host);
    const topPageElement = stack.find((el) => !isOverlayHostElement(el, overlay.host)) || null;
    return { supported: true, hostReceivedHit, topPageElement };
  }
  if (typeof document.elementFromPoint === "function") {
    const rawHit = document.elementFromPoint(cx, cy);
    if (!isOverlayHostElement(rawHit, overlay.host)) {
      return { supported: true, hostReceivedHit: false, topPageElement: rawHit || null };
    }
    const wasHidden = overlay.host.hidden;
    overlay.host.hidden = true;
    const underneath = document.elementFromPoint(cx, cy);
    overlay.host.hidden = wasHidden;
    if (isOverlayHostElement(underneath, overlay.host)) {
      return { supported: true, hostReceivedHit: true, topPageElement: overlay.video };
    }
    return { supported: true, hostReceivedHit: true, topPageElement: underneath || null };
  }
  return { supported: false, hostReceivedHit: true, topPageElement: overlay.video };
}

function hideOverlayHost(overlay) {
  if (!overlay) return;
  if (overlay.panel && !overlay.panel.hidden) {
    closeOverlayPanel(overlay);
  }
  if (overlay.host && !overlay.host.hidden) {
    overlay.host.hidden = true;
  }
}

if (typeof globalThis !== "undefined") {
  globalThis.FluxNetOverlayPlacement = {
    computeOverlayViewportPosition,
    resolveStableOverlayPosition,
    collectTopPlayerControls,
    computePanelViewportPosition,
    isPlayerInternalElement,
    isPointClippedByAncestors,
  };
}

function attachOverlayHost(video, host, viewportLayer = false) {
  if (viewportLayer) {
    host.style.cssText = `position:fixed;z-index:${OVERLAY_Z_INDEX};pointer-events:none;width:28px;height:28px`;
    document.documentElement.append(host);
    return null;
  }
  const container = resolveOverlayContainer(video);
  if (container) {
    host.style.cssText = `position:absolute;z-index:${OVERLAY_Z_INDEX};pointer-events:none;width:28px;height:28px`;
    container.append(host);
    return container;
  }
  // Fallback only for headless/mock environments where <video> has no parent container
  host.style.cssText = `position:absolute;z-index:${OVERLAY_Z_INDEX};pointer-events:none;width:28px;height:28px`;
  document.documentElement.append(host);
  return null;
}

function positionOverlays() {
  /* DEV_DIAGNOSTICS_START */
  overlayDiagnostic("positionOverlays", () => ({
    overlays: [...overlays].map(([video, overlay]) => ({
      video: overlayVideoId(video), url: diagnosticUrlIdentity(overlay.url), rect: diagnosticRect(video),
      hostHidden: overlay.host.hidden,
      hostRect: diagnosticRect(overlay.host),
      hitStack: document.elementsFromPoint(
        overlay.host.getBoundingClientRect().left + overlay.host.getBoundingClientRect().width / 2,
        overlay.host.getBoundingClientRect().top + overlay.host.getBoundingClientRect().height / 2,
      ).slice(0, 6).map((element) => ({
        tag: element.tagName, id: element.id || "", className: typeof element.className === "string" ? element.className.slice(0, 120) : "",
        text: (element.innerText || element.getAttribute("aria-label") || "").trim().slice(0, 120),
        fluxNetHost: element.matches?.('[data-fluxnet-video-overlay="true"]') || false,
      })),
    })),
    visiblePageControls: [...document.querySelectorAll('button, [role="button"]')].map((element) => ({
      text: (element.innerText || element.getAttribute("aria-label") || "").trim().slice(0, 120),
      rect: diagnosticRect(element),
      fluxNetHost: Boolean(element.closest('[data-fluxnet-video-overlay="true"]')),
    })).filter(({ rect }) => rect.width > 0 && rect.height > 0),
  }));
  /* DEV_DIAGNOSTICS_END */
  syncPageNavigationState();
  for (const video of trackedVideos) {
    if (!video.isConnected) {
      trackedVideos.delete(video);
      videoResizeObserver.unobserve(video);
      resizeObservedVideos.delete(video);
    }
  }
  for (const [video, overlay] of overlays) {
    if (!video.isConnected || !settings.videoOverlay) {
      /* DEV_DIAGNOSTICS_START */
      overlayDiagnostic("host-remove", () => ({ video: overlayVideoId(video), url: diagnosticUrlIdentity(overlay.url), rect: diagnosticRect(video) }));
      /* DEV_DIAGNOSTICS_END */
      closeOverlayPanel(overlay);
      overlay.host.remove();
      overlays.delete(video);
      continue;
    }
    const targetContainer = overlay.viewportLayer ? null : resolveOverlayContainer(video);
    if (
      (targetContainer && (overlay.container !== targetContainer || overlay.host.isConnected === false || (overlay.host.parentElement && overlay.host.parentElement !== targetContainer)))
      || (!targetContainer && overlay.host.isConnected === false)
    ) {
      overlay.container = attachOverlayHost(video, overlay.host, overlay.viewportLayer);
    }
    const rect = video.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 50 || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) {
      hideOverlayHost(overlay);
      continue;
    }
    const width = OVERLAY_BUTTON_SIZE;
    const height = OVERLAY_BUTTON_SIZE;
    const pad = OVERLAY_EDGE_PADDING;
    ensurePlayerChromeObserver(video, rect);
    const playerControls = collectTopPlayerControls(video, rect);
    const placed = resolveStableOverlayPosition(overlay, rect, playerControls, { size: width, pad });
    const centerX = placed.left + width / 2;
    const centerY = placed.top + height / 2;
    if (
      centerX < 0 || centerX >= innerWidth || centerY < 0 || centerY >= innerHeight
      || isPointClippedByAncestors(video, centerX, centerY)
    ) {
      hideOverlayHost(overlay);
      continue;
    }
    if (overlay.container && typeof overlay.container.getBoundingClientRect === "function") {
      const containerRect = overlay.container.getBoundingClientRect();
      const relLeft = placed.left - containerRect.left;
      const relTop = placed.top - containerRect.top;
      const minLeft = rect.left - containerRect.left + pad;
      const maxLeft = Math.max(minLeft, rect.right - containerRect.left - width - pad);
      const minTop = rect.top - containerRect.top + pad;
      const maxTop = Math.max(minTop, rect.bottom - containerRect.top - height - pad);
      overlay.host.style.left = `${Math.round(Math.min(maxLeft, Math.max(minLeft, relLeft)))}px`;
      overlay.host.style.top = `${Math.round(Math.min(maxTop, Math.max(minTop, relTop)))}px`;
    } else {
      overlay.host.style.left = `${Math.round(placed.left)}px`;
      overlay.host.style.top = `${Math.round(placed.top)}px`;
    }
    const playerRoot = findPlayerChromeRoot(video, rect);
    let hitInfo = hitTestOverlayPoint(centerX, centerY, overlay);
    if (hitInfo.supported) {
      if (!isPlayerInternalElement(hitInfo.topPageElement, video, rect, playerRoot)) {
        hideOverlayHost(overlay);
        continue;
      }
      if (overlay.host.hidden) {
        overlay.host.hidden = false;
        if (!overlay.viewportLayer) {
          hitInfo = hitTestOverlayPoint(centerX, centerY, overlay);
        }
      }
      if (!overlay.viewportLayer && !hitInfo.hostReceivedHit) {
        overlay.viewportLayer = true;
        overlay.container = attachOverlayHost(video, overlay.host, true);
        overlay.host.style.left = `${Math.round(placed.left)}px`;
        overlay.host.style.top = `${Math.round(placed.top)}px`;
      }
    } else if (overlay.host.hidden) {
      overlay.host.hidden = false;
    }
    if (overlay.panel && !overlay.panel.hidden) {
      positionOpenPanel(overlay);
    }
  }
}

function schedulePositionOverlays() {
  if (instanceDisposed || positionQueued) return;
  positionQueued = true;
  requestAnimationFrame(() => {
    positionQueued = false;
    if (instanceDisposed) return;
    positionOverlays();
  });
}

function addPlayerOverlay(video, url, mimeType = "", metadata = {}) {
  /* DEV_DIAGNOSTICS_START */
  overlayDiagnostic("addPlayerOverlay", () => {
    const sameVisualPlayers = [...overlays].filter(([otherVideo]) => {
    if (otherVideo === video) return false;
    const left = diagnosticRect(otherVideo);
    const right = diagnosticRect(video);
    return left.width > 0 && left.height > 0 && left.x === right.x && left.y === right.y
      && left.width === right.width && left.height === right.height;
    }).map(([otherVideo, otherOverlay]) => ({ video: overlayVideoId(otherVideo), url: diagnosticUrlIdentity(otherOverlay.url) }));
    return {
      video: overlayVideoId(video), url: diagnosticUrlIdentity(url),
      callSource: new Error().stack?.split("\n").slice(1, 5).map((line) => line.trim()),
      existingOverlay: overlays.has(video), sameVisualPlayers,
    };
  });
  /* DEV_DIAGNOSTICS_END */
  if (!settings.videoOverlay || !video?.isConnected) return false;
  const rect = video.getBoundingClientRect();
  const hasVisibleBox = rect.width >= 80 && rect.height >= 50;
  if (video.videoWidth <= 0 && video.videoHeight <= 0 && !(metadata.websiteVideo === true && hasVisibleBox)) return false;
  const classified = metadata.websiteVideo === true && /^https?:\/\//i.test(String(url || ""))
    ? { url: String(url), mediaType: "website-video", downloadable: true }
    : classifyMediaUrl(url, mimeType);
  if (!classified) return false;
  let overlay = overlays.get(video);
  if (!overlay) {
    const host = document.createElement("div");
    host.dataset.fluxnetVideoOverlay = "true";
    const shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `
      <style>
        :host{font:12px "Plus Jakarta Sans","Segoe UI",system-ui,sans-serif;color:#f2f4ea}
        button{font:inherit}
        .toggle{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid rgba(201,228,126,.54);border-radius:7px;background:rgba(24,27,18,.9);color:#f2f4ea;box-shadow:0 2px 8px rgba(0,0,0,.45);cursor:pointer;pointer-events:auto;transition:background-color 160ms ease,border-color 160ms ease,transform 160ms ease,box-shadow 160ms ease}
        .toggle:hover{background:#272c1c;border-color:#c9e47e;transform:translateY(-1px);box-shadow:0 4px 12px rgba(0,0,0,.5)}
        .toggle:active{transform:translateY(0) scale(.98)}
        .toggle:focus-visible{outline:2px solid #c9e47e;outline-offset:2px}
        .toggle svg{width:15px;height:15px;fill:none;stroke:#c9e47e;stroke-width:1.85;stroke-linecap:round;stroke-linejoin:round}
        .panel{position:fixed;top:0;left:0;width:242px;box-sizing:border-box;z-index:2147483645;padding:11px;border:1px solid rgba(255,255,255,.12);border-radius:10px;background:linear-gradient(180deg,#181b12f7,#12140cf7);box-shadow:0 12px 28px rgba(0,0,0,.62);pointer-events:auto}
        .panel[hidden]{display:none}
        .brand{margin-bottom:8px;color:#c9e47e;font-size:11px;font-weight:700;letter-spacing:.04em}
        label{display:block;margin:8px 0 4px;color:#abb29c;font-size:10px}
        .fn-dd{position:relative;width:100%}
        .fn-dd-trigger{width:100%;display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border:1px solid rgba(255,255,255,.12);border-radius:7px;background:rgba(0,0,0,.28);color:#f2f4ea;font-size:11.5px;line-height:1.3;text-align:left;cursor:pointer;transition:border-color 140ms ease,background-color 140ms ease}
        .fn-dd-trigger:hover:not(:disabled){border-color:rgba(255,255,255,.22)}
        .fn-dd.is-open .fn-dd-trigger,.fn-dd-trigger:focus-visible{border-color:rgba(201,228,126,.42);outline:2px solid #c9e47e;outline-offset:1px}
        .fn-dd-trigger:disabled{opacity:.48;cursor:not-allowed}
        .fn-dd-trigger-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto;min-width:0}
        .fn-dd-chevron{display:inline-flex;flex:0 0 auto;color:#abb29c;transition:transform 140ms ease,color 140ms ease}
        .fn-dd.is-open .fn-dd-chevron{transform:rotate(180deg);color:#c9e47e}
        @keyframes fnDdInB{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}
        @keyframes fnDdInT{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}
        .fn-dd-menu{position:fixed;z-index:2147483647;box-sizing:border-box;padding:5px;border:1px solid rgba(255,255,255,.14);border-radius:12px;background:#14160f;color:#f2f4ea;box-shadow:0 14px 34px rgba(0,0,0,.64);overflow-y:auto;overscroll-behavior:contain}
        .fn-dd-menu[hidden]{display:none}
        .fn-dd-menu.is-bottom{animation:fnDdInB 140ms ease both}
        .fn-dd-menu.is-top{animation:fnDdInT 140ms ease both}
        .fn-dd-menu::-webkit-scrollbar{width:6px}
        .fn-dd-menu::-webkit-scrollbar-track{background:transparent}
        .fn-dd-menu::-webkit-scrollbar-thumb{background:rgba(255,255,255,.16);border-radius:999px}
        .fn-dd-group+.fn-dd-group{margin-top:4px;padding-top:4px;border-top:1px solid rgba(255,255,255,.07)}
        .fn-dd-group-label{padding:4px 8px 3px;color:#9aa08c;font-size:9.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;user-select:none}
        .fn-dd-option{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:7px;color:#cfd5c3;font-size:11.5px;line-height:1.3;cursor:pointer;user-select:none;transition:background-color 120ms ease,color 120ms ease}
        .fn-dd-option.is-active:not(.is-disabled),.fn-dd-option:hover:not(.is-disabled){background:rgba(255,255,255,.065);color:#f2f4ea}
        .fn-dd-option.is-selected{background:rgba(201,228,126,.13);color:#f2f4ea;font-weight:600}
        .fn-dd-option.is-disabled{opacity:.44;color:#9aa08c;cursor:not-allowed}
        .fn-dd-opt-main{display:flex;flex-direction:column;min-width:0;flex:1 1 auto}
        .fn-dd-opt-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .fn-dd-opt-hint{color:#9aa08c;font-size:10px;font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .fn-dd-opt-right{display:inline-flex;align-items:center;gap:5px;flex:0 0 auto}
        .fn-dd-opt-meta{color:#9aa08c;font-size:10.5px;font-variant-numeric:tabular-nums}
        .fn-dd-check{display:inline-flex;color:#c9e47e}
        .status{margin:8px 0;color:#abb29c;font-size:10px;line-height:1.4}
        .start{width:100%;padding:7px 10px;border:1px solid #c9e47e;border-radius:7px;background:#c9e47e;color:#141709;font-weight:600;cursor:pointer;transition:background-color 160ms ease,border-color 160ms ease,transform 160ms ease,box-shadow 160ms ease,opacity 160ms ease}
        .start:hover:not(:disabled){background:#d5ec95;border-color:#dcf0a3;transform:translateY(-1px);box-shadow:0 4px 12px rgba(0,0,0,.35)}
        .start:active:not(:disabled){background:#b4d168;transform:translateY(0) scale(.98);box-shadow:none}
        .start:focus-visible{outline:2px solid #c9e47e;outline-offset:2px}
        .start:disabled{opacity:.42;cursor:not-allowed;transform:none;box-shadow:none}
        @media (prefers-reduced-motion:reduce){.toggle,.start,.fn-dd-chevron{transition:none}.fn-dd-menu.is-bottom,.fn-dd-menu.is-top{animation:none}.toggle:hover,.toggle:active,.start:hover,.start:active{transform:none}}
      </style>
      <button class="toggle" type="button" aria-label="Download with FluxNet" title="Download with FluxNet">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2v10m-4-4 4 4 4-4M3 14v3h14v-3"/></svg>
      </button>
      <section class="panel" hidden>
        <div class="brand">FLUXNET VIDEO</div>
        <label>Available source</label><div class="fn-dd quality" data-dd="quality"></div>
        <label>Format</label><div class="fn-dd format" data-dd="format"></div>
        <div class="status" role="status">Video resource detected.</div>
        <button class="start" type="button">Download with FluxNet</button>
      </section>`;
    const toggle = shadow.querySelector(".toggle");
    const panel = shadow.querySelector(".panel");
    const status = shadow.querySelector(".status");
    const download = shadow.querySelector(".start");
    const initialContext = extractVideoContext(video);
    overlay = {
      host,
      panel,
      toggle,
      video,
      videoId: getVideoId(video),
      boundBlobSrc: video.currentSrc || video.src || "",
      boundGeneration: Number.isInteger(metadata.mseGeneration) ? metadata.mseGeneration : 1,
      boundShortcode: metadata.boundShortcode ?? initialContext.shortcode ?? "",
      trackKind: metadata.trackKind || "muxed",
      websiteVideo: metadata.websiteVideo === true,
      sourceReset: false,
      url: classified.url,
      mimeType,
      width: metadata.width || video.videoWidth,
      height: metadata.height || video.videoHeight,
      manifestVariants: [],
      hlsPlaylist: null,
      availableSources: [],
      message: "",
      downloadStarted: false,
      quality: shadow.querySelector(".quality"),
      format: shadow.querySelector(".format"),
      status,
      download,
    };
    toggle.addEventListener("pointerenter", () => {
      overlay.pointerOverIcon = true;
    });
    toggle.addEventListener("pointerleave", () => {
      overlay.pointerOverIcon = false;
    });
    panel.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
      const target = event.target;
      if (target && !overlay.quality?.contains?.(target) && !overlay.format?.contains?.(target)) {
        closeOverlayDropdowns(overlay, false);
      }
    });
    panel.addEventListener("pointerenter", () => {
      overlay.pointerOverIcon = true;
    });
    panel.addEventListener("pointerleave", () => {
      overlay.pointerOverIcon = false;
    });
    toggle.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
    });
    toggle.addEventListener("mousedown", (event) => {
      event.stopPropagation();
    });
    toggle.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      syncPageNavigationState();
      if (overlay.websiteVideo) {
        refreshWebsiteVideoOverlay(overlay, { closeIfUrlChanged: false });
      }
      if (panel.hidden) {
        openOverlayPanel(overlay);
      } else {
        closeOverlayPanel(overlay);
      }
    });
    download.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (overlay.websiteVideo) {
        syncPageNavigationState();
        refreshWebsiteVideoOverlay(overlay, { closeIfUrlChanged: false });
      }
      if (download.disabled) return;
      if (!overlay.video?.isConnected || getVideoId(overlay.video) !== overlay.videoId) {
        overlay.message = "The selected video element is no longer active. Reopen FluxNet on this post to retry.";
        status.textContent = overlay.message;
        download.disabled = true;
        return;
      }
      const liveSrc = overlay.video.currentSrc || overlay.video.src || "";
      if (!overlay.websiteVideo && (overlay.boundBlobSrc !== liveSrc || overlay.sourceReset)) {
        overlay.message = "The video stream changed while scrolling. Reopen FluxNet on this post to retry.";
        status.textContent = overlay.message;
        download.disabled = true;
        return;
      }
      const context = extractVideoContext(overlay.video);
      if (overlay.boundShortcode && context.shortcode !== overlay.boundShortcode) {
        overlay.message = "The Instagram post changed before download started. Reopen FluxNet on this post to retry.";
        status.textContent = overlay.message;
        download.disabled = true;
        return;
      }
      const selected = overlay.availableSources.find((item) => item.url === overlay.quality.value);
      if (!selected || !globalThis.FluxNetVideoSources.canDownloadVideoSource(selected, overlay.downloadStarted)) {
        overlay.message = "Selected video source is no longer available. Reopen the selector and try again.";
        status.textContent = overlay.message;
        return;
      }
      const isWebsiteOrVideoOnly = selected.mediaType === "website-video" || selected.mediaType === "video-only";
      if (!isWebsiteOrVideoOnly && (overlay.trackKind === "video-only" || isConfirmedInstagramVideoOnlyUrl(selected.url, overlay.trackKind))) {
        overlay.message = "Instagram supplied a video-only DASH stream without audio; complete video download is unavailable.";
        status.textContent = overlay.message;
        download.disabled = true;
        return;
      }
      if (!isWebsiteOrVideoOnly && liveSrc.startsWith("blob:") && (mseBridgeActive || isInstagramHost())) {
        const liveMapping = blobToMediaUrl.get(liveSrc);
        if (!liveMapping
          || liveMapping.generation !== overlay.boundGeneration
          || liveMapping.trackKind === "video-only"
          || !sameMediaResourceUrl(liveMapping.mediaUrl, selected.url)) {
          overlay.message = "Verified video identity changed or became ambiguous. Reopen FluxNet on this post to retry.";
          status.textContent = overlay.message;
          download.disabled = true;
          return;
        }
      }
      const handoffId = createHandoffId();
      const rawFormatVal = overlay.format.value || selected.mediaType;
      const isWebsiteQualityChoice = typeof rawFormatVal === "string" && rawFormatVal.startsWith("website-video:");
      const resolvedFormat = isWebsiteQualityChoice ? "website-video" : rawFormatVal;
      const desiredQuality = isWebsiteQualityChoice ? rawFormatVal.slice("website-video:".length) : null;
      const lockedSelection = Object.freeze({
        type: "fluxnet:video-download",
        handoffId,
        videoId: overlay.videoId,
        mseGeneration: overlay.boundGeneration,
        trackKind: overlay.trackKind || "muxed",
        videoOnly: selected.videoOnly === true || selected.mediaType === "video-only",
        fallbackUrl: selected.fallbackUrl || null,
        sourceId: selected.sourceId || `${selected.mediaType}:${selected.url}`,
        url: selected.url,
        format: resolvedFormat,
        desiredQuality,
        width: selected.width ?? overlay.width ?? null,
        height: selected.height ?? overlay.height ?? null,
        pageTitle: document.title.slice(0, 512),
        pageUrl: context.pageUrl,
        shortcode: overlay.boundShortcode || context.shortcode,
        creator: context.creator,
      });
      contentDiag("download-click", {
        videoId: overlay.videoId,
        shortcode: context.shortcode,
        blobHash: safeDiagHash(overlay.video?.currentSrc || overlay.boundBlobSrc),
        overlayUrl: safeDiagUrlTag(overlay.url),
        selectedUrl: safeDiagUrlTag(selected.url),
        width: lockedSelection.width,
        height: lockedSelection.height,
      });
      download.disabled = true;
      overlay.downloadStarted = true;
      overlay.message = "Starting FluxNet handoff…";
      status.textContent = overlay.message;
      try {
        const sendPromise = chrome.runtime.sendMessage(lockedSelection);
        let timeoutId = null;
        const result = typeof setTimeout === "function"
          ? await Promise.race([
              sendPromise,
              new Promise((_, reject) => {
                timeoutId = setTimeout(
                  () => reject(new Error("FluxNet did not respond — is the app running? Click to retry")),
                  8000,
                );
              }),
            ])
          : await sendPromise;
        if (timeoutId !== null && typeof clearTimeout === "function") clearTimeout(timeoutId);
        if (!result?.ok || result?.acked === false) {
          throw new Error(result?.error || "FluxNet did not respond — is the app running? Click to retry");
        }
        overlay.downloadStarted = false;
        overlay.message = "Handoff sent to FluxNet. If you cancel the save dialog, click to retry.";
        status.textContent = overlay.message;
        download.disabled = !globalThis.FluxNetVideoSources.canDownloadVideoSource(selected, overlay.downloadStarted);
      } catch (error) {
        if (isExtensionContextInvalidated(error)) {
          teardownInstance();
          return;
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        overlay.message = /did not respond/i.test(errorMessage)
          ? errorMessage
          : `FluxNet unavailable: ${errorMessage}. No download was started.`;
        status.textContent = overlay.message;
        overlay.downloadStarted = false;
        if (/selected video format is no longer available/i.test(errorMessage)) {
          sentCandidateUrls.delete(selected.url);
          selected.registered = false;
          selected.pending = false;
          download.disabled = !globalThis.FluxNetVideoSources.canDownloadVideoSource(selected, overlay.downloadStarted);
        } else {
          download.disabled = false;
        }
      }
    });
    shadow.querySelectorAll("button,select").forEach((element) => {
      element.addEventListener("click", (event) => event.stopPropagation());
    });
    overlay.container = attachOverlayHost(video, host);
    overlays.set(video, overlay);
    /* DEV_DIAGNOSTICS_START */
    overlayDiagnostic("host-create", () => ({ video: overlayVideoId(video), url: diagnosticUrlIdentity(classified.url), hostCount: document.querySelectorAll('[data-fluxnet-video-overlay="true"]').length }));
    /* DEV_DIAGNOSTICS_END */
  }
  const isCurrentSource = classified.url === video.currentSrc;
  const currentBlobSrc = video.currentSrc || video.src || "";
  const incomingGen = Number.isInteger(metadata.mseGeneration) ? metadata.mseGeneration : null;
  const hasNewerMseGeneration = incomingGen !== null && incomingGen > (overlay.boundGeneration || 0);
  const nextTrackKind = isConfirmedInstagramVideoOnlyUrl(classified.url, metadata.trackKind)
    ? "video-only"
    : (metadata.trackKind || "muxed");
  const isVerifiedVideoOnlyRecovery = overlay.trackKind === "video-only"
    && nextTrackKind === "muxed"
    && incomingGen !== null
    && incomingGen >= (overlay.boundGeneration || 0);
  const wasReset = overlay.sourceReset === true;
  const urlChanged = overlay.url !== classified.url;
  const trackKindChanged = overlay.trackKind !== nextTrackKind;
  if (urlChanged) {
    // Allow updating an existing blob overlay ONLY when a newer MSE generation
    // is verified, the overlay is recovering from a verified reset, or a
    // video-only MSE mapping upgraded to its verified progressive MP4.
    if (!isCurrentSource && overlay.boundBlobSrc && overlay.boundBlobSrc === currentBlobSrc
      && !sameMediaResourceUrl(overlay.url, classified.url)
      && !hasNewerMseGeneration
      && !wasReset
      && !isVerifiedVideoOnlyRecovery) {
      return false;
    }
    overlay.message = "";
    overlay.downloadStarted = false;
    overlay.availableSources = [];
    overlay.hlsPlaylist = null;
  } else if (wasReset || trackKindChanged) {
    overlay.message = "";
    overlay.downloadStarted = false;
    overlay.availableSources = [];
  }
  overlay.sourceReset = false;
  overlay.boundBlobSrc = currentBlobSrc;
  if (incomingGen !== null) overlay.boundGeneration = incomingGen;
  overlay.trackKind = nextTrackKind;
  if (hasNewerMseGeneration || urlChanged || wasReset || !overlay.boundShortcode) {
    const refreshedContext = extractVideoContext(video);
    overlay.boundShortcode = metadata.boundShortcode ?? refreshedContext.shortcode ?? "";
  }
  if (overlay.trackKind === "video-only") {
    overlay.availableSources = [];
  }
  overlay.url = classified.url;
  overlay.mimeType = mimeType;
  overlay.width = metadata.width || (isCurrentSource ? video.videoWidth : null);
  overlay.height = metadata.height || (isCurrentSource ? video.videoHeight : null);
  overlay.manifestVariants = Array.isArray(metadata.manifestVariants) ? metadata.manifestVariants : overlay.manifestVariants;
  overlay.hlsPlaylist = metadata.hlsPlaylist || overlay.hlsPlaylist;
  if (Array.isArray(metadata.availableSources) && metadata.availableSources.length) {
    const mergedSources = new Map(overlay.availableSources.map((source) => [source.url, source]));
    metadata.availableSources.forEach((source) => mergedSources.set(source.url, {
      ...source,
      sourceId: source.sourceId || `${source.mediaType}:${source.url}`,
      ...registrationState(source.url),
      ...((source.mediaType === "hls" || source.mediaType === "website-video" || source.mediaType === "video-only")
        ? { registered: true, pending: false }
        : {}),
    }));
    overlay.availableSources = [...mergedSources.values()];
  } else if ((classified.downloadable || (classified.mediaType === "hls" && overlay.hlsPlaylist))
    && !overlay.availableSources.length) {
    const resolvedType = classified.mediaType === "hls" ? "hls" : classified.mediaType;
    overlay.availableSources = [{
      url: classified.url,
      sourceId: `${resolvedType}:${classified.url}`,
      mediaType: resolvedType,
      width: overlay.width,
      height: overlay.height,
      ...(classified.mediaType === "hls"
        ? { registered: true }
        : registrationState(classified.url)),
    }];
  }
  if (metadata.manifestStatus) overlay.message = metadata.manifestStatus;
  else if (metadata.manifestLoading) overlay.message = "Checking manifest availability…";
  else if (metadata.manifestVariants?.length) overlay.message = "";
  updateSelector(overlay);
  schedulePositionOverlays();
  return true;
}

// Video-only element filter adapted from lolizei/Video-grabber (shared/media.js & content/dom-scan.js, MIT):
// Rejects <img>, .gif/.gifv/image sources, and poster-only <video> placeholders with no real video track.
const IMAGE_OR_GIF_URL_RE = /\.(?:gif|gifv|webp|png|jpe?g|svg|avif|bmp|ico)(?:[?#]|$)/i;

function isRealVideoElement(video, candidates, sources) {
  if (!(video instanceof HTMLVideoElement) || !video.isConnected) return false;
  for (const url of candidates) {
    if (typeof url === "string" && IMAGE_OR_GIF_URL_RE.test(url)) return false;
  }
  const typeAttrs = [video.getAttribute("type"), ...sources.map((s) => s.type)].filter(Boolean);
  if (typeAttrs.some((t) => /^image\//i.test(String(t).trim()))) return false;
  // Exclude poster-only <video> elements that carry no real video source or decoded video frames
  const hasRealSource = candidates.length > 0;
  const hasDecodedVideo = video.videoWidth > 0 && video.videoHeight > 0;
  if (!hasRealSource && !hasDecodedVideo) return false;
  return true;
}

function inspectVideo(video) {
  if (instanceDisposed || !(video instanceof HTMLVideoElement) || !video.isConnected) return;
  trackedVideos.add(video);
  if (!resizeObservedVideos.has(video)) {
    resizeObservedVideos.add(video);
    videoResizeObserver.observe(video);
  }
  if (!watchedVideos.has(video)) {
    watchedVideos.add(video);
    for (const eventName of ["loadedmetadata", "loadeddata", "playing", "resize", "emptied", "durationchange"]) {
      video.addEventListener(eventName, () => {
        inspectVideo(video);
        schedulePositionOverlays();
      });
    }
  }
  const sources = [...video.querySelectorAll("source")];
  const candidates = [...new Set([video.currentSrc, video.src, ...sources.map((source) => source.src)].filter(Boolean))];
  if (!isRealVideoElement(video, candidates, sources)) {
    return;
  }
  for (const url of candidates) {
    const source = sources.find((element) => element.src === url);
    const mimeType = source?.type || video.getAttribute("type") || "";
    const playableVideo = url === video.currentSrc && video.videoWidth > 0 && video.videoHeight > 0;
    void sendCandidate(url, {
      mimeType,
      width: url === video.currentSrc ? video.videoWidth : null,
      height: url === video.currentSrc ? video.videoHeight : null,
      fromPlayer: true,
      playableVideo,
    });
  }
  const selectedUrl = candidates.find((url) => {
    const source = sources.find((element) => element.src === url);
    const classified = classifyMediaUrl(url, source?.type || video.getAttribute("type") || "",
      url === video.currentSrc && video.videoWidth > 0 && video.videoHeight > 0);
    return classified?.downloadable && classified.mediaType === "mp4";
  }) || candidates.find((url) => {
    const source = sources.find((element) => element.src === url);
    return classifyMediaUrl(url, source?.type || video.getAttribute("type") || "",
      url === video.currentSrc && video.videoWidth > 0 && video.videoHeight > 0)?.downloadable;
  }) || candidates.find((url) => {
    const source = sources.find((element) => element.src === url);
    return classifyMediaUrl(url, source?.type || video.getAttribute("type") || "",
      url === video.currentSrc && video.videoWidth > 0 && video.videoHeight > 0);
  });
  attachConfirmedVideoResources();
  if (!selectedUrl) {
    // Universal fallback: on any non-Instagram site (YouTube, Facebook, X, TikTok, Vimeo, news sites, etc.),
    // attach a FluxNet Video overlay to visible <video> elements (including MSE/blob: players) so the user
    // can route the page/post video URL through FluxNet's yt-dlp + FFmpeg discovery and merge pipeline.
    if (!overlays.has(video) && !isInstagramHost()) {
      const rect = video.getBoundingClientRect();
      const visible = rect.width >= 80 && rect.height >= 50;
      const context = extractVideoContext(video);
      if (visible && context.pageUrl && /^https?:\/\//i.test(context.pageUrl)) {
        addPlayerOverlay(video, context.pageUrl, "", {
          websiteVideo: true,
          width: video.videoWidth || null,
          height: video.videoHeight || null,
          availableSources: [{
            url: context.pageUrl,
            sourceId: `website-video:${context.pageUrl}`,
            mediaType: "website-video",
            width: video.videoWidth || null,
            height: video.videoHeight || null,
            registered: true,
          }],
          manifestStatus: "Video detected. Choose a quality and click Download.",
        });
      }
    } else if (overlays.has(video)) {
      const existing = overlays.get(video);
      if (existing?.websiteVideo) {
        refreshWebsiteVideoOverlay(existing, { closeIfUrlChanged: true });
      }
    }
    return;
  }
  const selectedSource = sources.find((source) => source.src === selectedUrl);
  const selectedMimeType = selectedSource?.type || video.getAttribute("type") || "";
  const selected = classifyMediaUrl(selectedUrl, selectedMimeType,
    selectedUrl === video.currentSrc && video.videoWidth > 0 && video.videoHeight > 0);
  if (selected) {
    const availableSources = candidates
      .map((url) => {
        const source = sources.find((element) => element.src === url);
        const mimeType = source?.type || video.getAttribute("type") || "";
        const classified = classifyMediaUrl(url, mimeType,
          url === video.currentSrc && video.videoWidth > 0 && video.videoHeight > 0);
        if (!classified?.downloadable) return null;
        return {
          url: classified.url,
          mediaType: classified.mediaType,
          width: url === video.currentSrc ? video.videoWidth || null : null,
          height: url === video.currentSrc ? video.videoHeight || null : null,
          ...registrationState(classified.url),
        };
      })
      .filter(Boolean);
    addPlayerOverlay(video, selectedUrl, selectedMimeType, {
      width: selectedUrl === video.currentSrc ? video.videoWidth : null,
      height: selectedUrl === video.currentSrc ? video.videoHeight : null,
      manifestLoading: !selected.downloadable,
      availableSources,
    });
  }
}

function scanResources() {
  if (instanceDisposed) return;
  syncPageNavigationState();
  for (const entry of performance.getEntriesByType("resource")) {
    const classified = classifyMediaUrl(entry.name);
    if (classified && !classified.downloadable && !classified.videoOnly) sendCandidate(entry.name);
  }
  document.querySelectorAll("video").forEach(inspectVideo);
  schedulePositionOverlays();
}

function inspectAddedNode(node) {
  if (!(node instanceof Element)) return;
  const videos = new Set();
  if (node.matches("video")) videos.add(node);
  node.querySelectorAll("video").forEach((video) => videos.add(video));
  if (node.matches("source")) {
    const video = node.closest("video");
    if (video) videos.add(video);
  }
  node.querySelectorAll("source").forEach((source) => {
    const video = source.closest("video");
    if (video) videos.add(video);
  });
  videos.forEach(inspectVideo);
}

function scheduleScan() {
  if (instanceDisposed || refreshQueued) return;
  refreshQueued = true;
  queueMicrotask(() => {
    refreshQueued = false;
    if (instanceDisposed) return;
    scanResources();
  });
}

const mutationObserver = new MutationObserver((mutations) => {
  let hasRelevantMutation = false;
  for (const mutation of mutations) {
    if (mutation.target?.dataset?.fluxnetVideoOverlay === "true") continue;
    hasRelevantMutation = true;
    if (mutation.type === "attributes") {
      if (mutation.target instanceof HTMLVideoElement) inspectVideo(mutation.target);
      else if (mutation.target instanceof HTMLSourceElement) inspectVideo(mutation.target.closest("video"));
      continue;
    }
    mutation.addedNodes.forEach(inspectAddedNode);
  }
  if (hasRelevantMutation) {
    schedulePositionOverlays();
  }
});

mutationObserver.observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["src", "type", "hidden"],
});

if ("PerformanceObserver" in window) {
  try {
    resourcePerfObserver = new PerformanceObserver((list) => {
      if (instanceDisposed) return;
      for (const entry of list.getEntries()) {
        const classified = classifyMediaUrl(entry.name);
        if (classified && !classified.downloadable && !classified.videoOnly) sendCandidate(entry.name);
      }
    });
    resourcePerfObserver.observe({ type: "resource", buffered: true });
  } catch (error) {
    console.debug("FluxNet resource timing observer unavailable:", error);
  }
}

const onDocumentClick = (event) => {
  if (instanceDisposed) return;
  if (overlays.size > 0) {
    schedulePositionOverlays();
  }
  if (event.button === 0 && event.target instanceof Element) {
    const clickedVideo = event.composedPath().find((node) => node instanceof HTMLVideoElement)
      || event.target.closest("video");
    if (clickedVideo) {
      inspectVideo(clickedVideo);
      requestAnimationFrame(() => inspectVideo(clickedVideo));
    }
  }
  if (!settings.automaticDownloadDetection || event.button !== 0 || event.defaultPrevented
    || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
  if (event.isTrusted) downloadGestureTracker.noteTrustedClick();
  const anchor = event.target.closest("a[href]");
  if (!anchor) return;
  const gestureKind = downloadGestureTracker.authorizeDownloadClick(event.isTrusted);
  if (!gestureKind) return;
  let url;
  try {
    url = new URL(anchor.href);
  } catch {
    return;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
  try {
    void chrome.runtime.sendMessage({
      type: "fluxnet:user-download-click",
      gestureKind,
      url: url.href,
      filename: anchor.download || null,
      allowNewTab: Boolean(anchor.target && !["_self", "_top"].includes(anchor.target.toLowerCase())),
      pageTitle: document.title.slice(0, 512),
      pageDomain: location.hostname.slice(0, 512),
    }).catch((error) => {
      if (isExtensionContextInvalidated(error)) teardownInstance();
    });
  } catch (error) {
    if (isExtensionContextInvalidated(error)) teardownInstance();
  }
};
document.addEventListener("click", onDocumentClick, true);

const onRuntimeMessage = (message) => {
  if (instanceDisposed) return;
  if (message?.type === "fluxnet:collect") {
    syncPageNavigationState();
    scheduleScan();
  }
  if (message?.type === "fluxnet:resource-rejected" && typeof message.url === "string") {
    const reason = String(message.reason || "FluxNet rejected this incomplete media response.").slice(0, 240);
    registrationFailures.set(message.url, reason);
    for (const overlay of overlays.values()) {
      const source = overlay.availableSources.find((item) => sameMediaResourceUrl(item.url, message.url));
      if (!source) continue;
      source.registered = false;
      source.pending = false;
      source.registrationError = reason;
      if (sameMediaResourceUrl(overlay.url, message.url)) overlay.message = reason;
      updateSelector(overlay);
    }
  }
  if (message?.type === "fluxnet:resource-confirmed") {
    if (globalThis.FluxNetVideoMedia?.isInstagramAudioOnlyMediaUrl?.(message.url)) return;
    const isVideoOnly = message.videoOnly === true || isConfirmedInstagramVideoOnlyUrl(message.url);
    const confirmed = classifyMediaUrl(message.url, message.mimeType || "", isVideoOnly);
    if (confirmed?.downloadable && !isVideoOnly && message.downloadable !== false) {
      sentCandidateUrls.add(confirmed.url);
      registrationFailures.delete(confirmed.url);
      updateOverlaySourceRegistration(confirmed.url, true);
    }
    if (confirmed?.downloadable || isVideoOnly || message.mediaType === "hls" || message.mediaType === "dash") {
      syncPageNavigationState();
      const seq = ++confirmedResourceSeq;
      contentDiag("resource-confirmed", {
        seq,
        url: safeDiagUrlTag(message.url),
        mediaType: message.mediaType,
        videoOnly: isVideoOnly,
      });
      const existingConfirmed = confirmedVideoResources.get(message.url);
      confirmedVideoResources.delete(message.url);
      confirmedVideoResources.set(message.url, {
        ...message,
        videoOnly: isVideoOnly,
        downloadable: !isVideoOnly && message.downloadable !== false,
        receivedAt: Date.now(),
        pageKey: getCurrentPageKey(),
        attachedVideo: existingConfirmed?.attachedVideo?.isConnected ? existingConfirmed.attachedVideo : null,
      });
      if (confirmedVideoResources.size > 100) {
        confirmedVideoResources.delete(confirmedVideoResources.keys().next().value);
      }
      document.querySelectorAll("video").forEach(inspectVideo);
      attachConfirmedVideoResources();
    }
  }
  if (message?.type === "fluxnet:settings") {
    settings = normalizeSettings(message.settings);
    if (!settings.videoOverlay) schedulePositionOverlays();
    else scheduleScan();
  }
};
chrome.runtime.onMessage.addListener(onRuntimeMessage);

let lastPointerRepositionAt = 0;
const onPointerActivity = (event) => {
  if (instanceDisposed || overlays.size === 0) return;
  if (event && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
    lastPointerPos = { x: event.clientX, y: event.clientY };
  }
  const now = typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
  if (now - lastPointerRepositionAt < 120) return;
  lastPointerRepositionAt = now;
  schedulePositionOverlays();
};
const onControlTransitionEnd = (event) => {
  if (instanceDisposed || overlays.size === 0) return;
  if (event?.propertyName === "opacity" || event?.propertyName === "transform" || event?.propertyName === "visibility") {
    schedulePositionOverlays();
  }
};

const onSpaNavigate = () => {
  if (instanceDisposed) return;
  syncPageNavigationState();
  scheduleScan();
};
window.addEventListener("pageshow", onSpaNavigate);
window.addEventListener("popstate", onSpaNavigate);
window.addEventListener("hashchange", onSpaNavigate);
window.addEventListener("yt-navigate-finish", onSpaNavigate);
window.addEventListener("yt-page-data-updated", onSpaNavigate);
document.addEventListener("yt-navigate-finish", onSpaNavigate);
document.addEventListener("yt-page-data-updated", onSpaNavigate);
window.addEventListener("resize", schedulePositionOverlays, { passive: true });
window.addEventListener("scroll", schedulePositionOverlays, { passive: true, capture: true });
window.addEventListener("fullscreenchange", schedulePositionOverlays);
document.addEventListener("pointermove", onPointerActivity, { passive: true });
document.addEventListener("transitionend", onControlTransitionEnd, { passive: true });
window.visualViewport?.addEventListener("resize", schedulePositionOverlays, { passive: true });
window.visualViewport?.addEventListener("scroll", schedulePositionOverlays, { passive: true });

const onMseBridgeReady = (event) => {
  if (instanceDisposed) return;
  mseBridgeActive = true;
  if (typeof event?.detail?.build === "string") {
    observedMseBuildId = event.detail.build;
  }
  contentDiag("mse-bridge-ready", {
    mseBridgeActive: true,
    contentBuild: FLUXNET_CONTENT_BUILD_ID,
    mseBuild: observedMseBuildId,
    buildMatch: observedMseBuildId === FLUXNET_CONTENT_BUILD_ID,
  });
};
document.addEventListener("fluxnet:mse-bridge-ready", onMseBridgeReady);

const onMseDiagReport = (event) => {
  if (instanceDisposed) return;
  if (event?.detail && typeof event.detail === "object") {
    contentDiag("pipeline-report", event.detail);
  }
};
document.addEventListener("fluxnet:mse-diag-report", onMseDiagReport);

const onMseBlobReset = (event) => {
  if (instanceDisposed) return;
  mseBridgeActive = true;
  const detail = event?.detail;
  if (!detail || typeof detail.blobUrl !== "string") return;
  blobToMediaUrl.delete(detail.blobUrl);
  contentDiag("mse-blob-reset", {
    blobHash: safeDiagHash(detail.blobUrl),
    generation: detail.generation ?? null,
    reason: detail.reason || "reset",
  });
  for (const overlay of overlays.values()) {
    if (overlay.boundBlobSrc === detail.blobUrl) {
      overlay.sourceReset = true;
      overlay.availableSources = [];
      overlay.download.disabled = true;
      overlay.message = "Video stream reset; waiting for verified video source…";
      overlay.status.textContent = overlay.message;
      updateSelector(overlay);
    }
  }
};
document.addEventListener("fluxnet:mse-blob-reset", onMseBlobReset);

const onMseVideoSource = (event) => {
  if (instanceDisposed) return;
  mseBridgeActive = true;
  const detail = event?.detail;
  if (!detail || typeof detail.blobUrl !== "string" || typeof detail.mediaUrl !== "string") return;
  if (!detail.blobUrl.startsWith("blob:")) return;
  if (globalThis.FluxNetVideoMedia?.isInstagramAudioOnlyMediaUrl?.(detail.mediaUrl)) return;
  const generation = Number.isInteger(detail.generation) && detail.generation > 0 ? detail.generation : 1;
  const trackKind = detail.trackKind === "video-only" || isConfirmedInstagramVideoOnlyUrl(detail.mediaUrl)
    ? "video-only"
    : "muxed";
  const width = Number.isInteger(detail.width) && detail.width > 0 ? detail.width : null;
  const height = Number.isInteger(detail.height) && detail.height > 0 ? detail.height : null;
  const shortcode = typeof detail.shortcode === "string" ? detail.shortcode : "";
  contentDiag("mse-video-source", {
    blobHash: safeDiagHash(detail.blobUrl),
    generation,
    trackKind,
    sourceOrigin: detail.sourceOrigin || "mse-stream",
    mediaUrl: safeDiagUrlTag(detail.mediaUrl),
  });
  if (trackKind === "video-only" || (detail.mseStreamVideoOnly === true && typeof detail.mseStreamUrl === "string")) {
    const rawVideoOnlyUrl = typeof detail.mseStreamUrl === "string" && detail.mseStreamUrl
      ? detail.mseStreamUrl
      : detail.mediaUrl;
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      void chrome.runtime.sendMessage({
        type: "fluxnet:media-video-only",
        url: rawVideoOnlyUrl,
      }).catch(() => {});
    }
  }
  blobToMediaUrl.delete(detail.blobUrl);
  blobToMediaUrl.set(detail.blobUrl, {
    mediaUrl: detail.mediaUrl,
    generation,
    trackKind,
    width,
    height,
    shortcode,
  });
  if (blobToMediaUrl.size > 120) {
    blobToMediaUrl.delete(blobToMediaUrl.keys().next().value);
  }
  const matchingVideo = [...trackedVideos].find((video) => (
    video.isConnected && (video.currentSrc === detail.blobUrl || video.src === detail.blobUrl)
  ));
  if (trackKind !== "video-only") {
    void sendCandidate(detail.mediaUrl, {
      mimeType: "video/mp4",
      width: width || matchingVideo?.videoWidth || null,
      height: height || matchingVideo?.videoHeight || null,
      fromPlayer: true,
      playableVideo: Boolean(matchingVideo && matchingVideo.videoWidth > 0 && matchingVideo.videoHeight > 0),
    });
  } else if (matchingVideo) {
    const ctx = extractVideoContext(matchingVideo);
    addPlayerOverlay(matchingVideo, detail.mediaUrl, "video/mp4", {
      width: matchingVideo.videoWidth,
      height: matchingVideo.videoHeight,
      mseGeneration: generation,
      trackKind: "video-only",
      boundShortcode: ctx.shortcode || "",
      availableSources: [],
      manifestStatus: "Instagram supplied a video-only DASH stream without audio; complete video download is unavailable.",
    });
  }
  document.querySelectorAll("video").forEach(inspectVideo);
  attachConfirmedVideoResources();
};
document.addEventListener("fluxnet:mse-video-source", onMseVideoSource);

const onContentTakeover = (event) => {
  if (event?.detail?.instanceId && event.detail.instanceId !== CONTENT_INSTANCE_ID) {
    teardownInstance();
  }
};
document.addEventListener(CONTENT_TAKEOVER_EVENT, onContentTakeover);

function teardownInstance() {
  if (instanceDisposed) return;
  instanceDisposed = true;
  if (activeOpenOverlay) {
    closeOverlayPanel(activeOpenOverlay);
  } else {
    try { document.removeEventListener("pointerdown", onPopupOutsidePointerDown, true); } catch { /* ignore */ }
    try { document.removeEventListener("keydown", onPopupEscapeKey, true); } catch { /* ignore */ }
  }
  try { mutationObserver.disconnect(); } catch { /* ignore */ }
  try { videoResizeObserver.disconnect(); } catch { /* ignore */ }
  try { resourcePerfObserver?.disconnect(); } catch { /* ignore */ }
  for (const entry of playerChromeObservers.values()) {
    try { entry.clearTimer(); } catch { /* ignore */ }
    try { entry.observer.disconnect(); } catch { /* ignore */ }
  }
  playerChromeObservers.clear();
  try { document.removeEventListener("click", onDocumentClick, true); } catch { /* ignore */ }
  try { document.removeEventListener("pointermove", onPointerActivity, { passive: true }); } catch { /* ignore */ }
  try { document.removeEventListener("transitionend", onControlTransitionEnd, { passive: true }); } catch { /* ignore */ }
  try { document.removeEventListener("fluxnet:mse-bridge-ready", onMseBridgeReady); } catch { /* ignore */ }
  try { document.removeEventListener("fluxnet:mse-diag-report", onMseDiagReport); } catch { /* ignore */ }
  try { document.removeEventListener("fluxnet:mse-blob-reset", onMseBlobReset); } catch { /* ignore */ }
  try { document.removeEventListener("fluxnet:mse-video-source", onMseVideoSource); } catch { /* ignore */ }
  try { document.removeEventListener(CONTENT_TAKEOVER_EVENT, onContentTakeover); } catch { /* ignore */ }
  try { window.removeEventListener("pageshow", onSpaNavigate); } catch { /* ignore */ }
  try { window.removeEventListener("popstate", onSpaNavigate); } catch { /* ignore */ }
  try { window.removeEventListener("hashchange", onSpaNavigate); } catch { /* ignore */ }
  try { window.removeEventListener("yt-navigate-finish", onSpaNavigate); } catch { /* ignore */ }
  try { window.removeEventListener("yt-page-data-updated", onSpaNavigate); } catch { /* ignore */ }
  try { document.removeEventListener("yt-navigate-finish", onSpaNavigate); } catch { /* ignore */ }
  try { document.removeEventListener("yt-page-data-updated", onSpaNavigate); } catch { /* ignore */ }
  try { window.removeEventListener("resize", schedulePositionOverlays, { passive: true }); } catch { /* ignore */ }
  try { window.removeEventListener("scroll", schedulePositionOverlays, { passive: true, capture: true }); } catch { /* ignore */ }
  try { window.removeEventListener("fullscreenchange", schedulePositionOverlays); } catch { /* ignore */ }
  try { window.visualViewport?.removeEventListener("resize", schedulePositionOverlays, { passive: true }); } catch { /* ignore */ }
  try { window.visualViewport?.removeEventListener("scroll", schedulePositionOverlays, { passive: true }); } catch { /* ignore */ }
  try { chrome.runtime?.onMessage?.removeListener?.(onRuntimeMessage); } catch { /* ignore */ }
  for (const overlay of overlays.values()) {
    try { overlay.host?.remove(); } catch { /* ignore */ }
  }
  overlays.clear();
  trackedVideos.clear();
  if (typeof window !== "undefined" && window.__fluxnetContentTeardown === teardownInstance) {
    try { delete window.__fluxnetContentTeardown; } catch { window.__fluxnetContentTeardown = null; }
  }
}

if (typeof window !== "undefined") {
  window.__fluxnetContentTeardown = teardownInstance;
}

contentDiag("content-start", {
  build: FLUXNET_CONTENT_BUILD_ID,
  path: getCurrentPageKey(),
  mseBridgeActive,
});

try {
  if (typeof CustomEvent === "function" && typeof document.dispatchEvent === "function") {
    document.dispatchEvent(new CustomEvent("fluxnet:mse-sync-request"));
  }
} catch {
  // ignore in non-DOM test harnesses
}

try {
  void chrome.storage.local.get("settings").then(({ settings: saved }) => {
    if (instanceDisposed) return;
    settings = normalizeSettings(saved);
    scanResources();
    try {
      void chrome.runtime.sendMessage({
        type: "fluxnet:content-ready",
        url: typeof location.href === "string" ? location.href : "",
      }).catch((error) => {
        if (isExtensionContextInvalidated(error)) teardownInstance();
      });
    } catch (error) {
      if (isExtensionContextInvalidated(error)) teardownInstance();
    }
  }).catch((error) => {
    if (isExtensionContextInvalidated(error)) {
      teardownInstance();
      return;
    }
    console.error("Could not load FluxNet detection settings:", error);
  });
} catch (error) {
  if (isExtensionContextInvalidated(error)) teardownInstance();
}
})();
