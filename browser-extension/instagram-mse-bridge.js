(() => {
  const BRIDGE_BUILD_ID = "phase-a1-diag-v3";
  const previousBridgeState = globalThis.__FLUXNET_INSTAGRAM_MSE_BRIDGE__;
  if (previousBridgeState === BRIDGE_BUILD_ID) return;
  const supersededPreviousBridge = previousBridgeState
    ? String(previousBridgeState)
    : null;
  globalThis.__FLUXNET_INSTAGRAM_MSE_BRIDGE__ = BRIDGE_BUILD_ID;

  const MAX_FINGERPRINTS = 1200;
  const MAX_BLOB_MAPPINGS = 120;
  const MAX_PROGRESSIVE_ENTRIES = 200;
  const MAX_CLONE_SCAN_BYTES = 65_536;
  const MAX_JSON_SCAN_BYTES = 5 * 1024 * 1024;
  const MAX_DASH_MANIFEST_CHARS = 524_288;
  const MAX_JSON_WALK_DEPTH = 28;
  const MAX_JSON_WALK_NODES = 25_000;
  const MAX_BOX_HASH_BYTES = 4096;
  const MIN_UNIQUE_BOX_BYTES = 24;
  // Never fingerprint 'ftyp' alone: Instagram fMP4 init segments share identical
  // 24-byte 'ftyp' headers across different videos. Only hash content-bearing boxes.
  const UNIQUE_MP4_BOX_TYPES = new Set(["moov", "sidx", "moof", "mdat"]);
  const NON_VIDEO_EXT_RE = /\.(?:jpg|jpeg|png|gif|webp|avif|svg|css|js|mjs|json|txt|html|mpd|m3u8|aac|m4a|mp3|ogg|opus|wav)$/i;
  const AMBIGUOUS = Symbol("fluxnet-ambiguous");

  const mediaSourceState = new WeakMap();
  const blobUrlToMs = new Map();
  let nextMediaSourceId = 1;
  const sourceBufferInfo = new WeakMap();
  let nextSourceBufferId = 1;
  let appendBufferSeq = 0;
  const responseToUrl = new WeakMap();
  const arrayBufferToUrl = new WeakMap();
  const fingerprintToUrl = new Map();
  const trackKindByIdentity = new Map();
  const blobUrlToMapping = new Map();
  const progressiveByAssetId = new Map();
  const progressiveByDashIdentity = new Map();
  const progressiveByShortcode = new Map();
  const scannedScriptElements = new WeakSet();
  let initialScriptsScanned = false;

  function safeShortHash(value) {
    const str = String(value || "");
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i += 1) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
  }

  function safeUrlTag(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) return { hash: "", pathTail: "", host: "" };
    try {
      const parsed = new URL(rawUrl, location.href);
      const canonical = `${parsed.origin}${parsed.pathname}`;
      const segments = parsed.pathname.split("/").filter(Boolean);
      return {
        hash: safeShortHash(canonical),
        pathTail: segments.slice(-2).join("/"),
        host: parsed.hostname,
      };
    } catch {
      return { hash: safeShortHash(rawUrl), pathTail: "", host: "" };
    }
  }

  const nativeWarn = typeof console !== "undefined" && typeof console.warn === "function"
    ? console.warn.bind(console)
    : null;
  const diagState = {
    build: BRIDGE_BUILD_ID,
    supersededPreviousBridge,
    bridgeStarted: true,
    startedAt: Date.now(),
    counts: {
      createObjectURL: 0,
      addSourceBuffer: 0,
      removeSourceBuffer: 0,
      indexBytes: 0,
      progressiveIndexed: 0,
      appendCalls: 0,
      appendMatched: 0,
      appendNoMatch: 0,
      mappingsEmitted: 0,
      resetsEmitted: 0,
    },
    pipeline: {
      domReadyStateAtStart: typeof document !== "undefined" ? (document.readyState || "") : "",
      docElementAtStart: typeof document !== "undefined" && Boolean(document.documentElement),
      ssrScriptsTotal: 0,
      ssrScriptsWithVideoVersionsText: 0,
      ssrScriptsWithDashManifestText: 0,
      nonJsonScriptsWithVideoVersionsText: 0,
      sameOriginResponsesSummary: [],
      otherInstagramJsonRequests: [],
      apiRequestsSeen: 0,
      apiResponsesInspected: 0,
      apiResponsesWithVideoVersionsText: 0,
      jsonParseOk: 0,
      jsonParseFailed: 0,
      walkMaxDepthHit: 0,
      walkNodeLimitHit: 0,
      shadowUnboundedAudit: {
        nodesWithVideoVersionsNonEmpty: 0,
        nodesWithVideoVersionsEmpty: 0,
        nodesWithDashManifestOnly: 0,
        foundBeyondDepth28: 0,
        foundBeyondNode25k: 0,
        observedDepths: [],
        observedVisitedCounts: [],
        sampleNodeShapes: [],
      },
      videoVersionsArraysFound: 0,
      videoVersionsEmptyArrays: 0,
      candidatesInspected: 0,
      candidatesAccepted: 0,
      candidateRejections: {
        missingUrl: 0,
        notIgCdnVideoUrl: 0,
        stripRangeFailed: 0,
        isVideoOnlyFlag: 0,
        videoOnlyTag: 0,
        dashTagWithoutProgressive: 0,
        trackClassifierRejected: 0,
      },
      sampleCandidateProfiles: [],
      mediaNodesIndexed: 0,
      mediaNodesRejectedNoIdentity: 0,
      identitiesExtracted: {
        withProgAssetId: 0,
        withNodeAssetId: 0,
        withDashManifestAssetId: 0,
        withDashManifestUrls: 0,
        withShortcode: 0,
        carouselNodes: 0,
      },
      resolutionAttempts: {
        total: 0,
        matchedByAssetId: 0,
        matchedByDashUrl: 0,
        matchedByShortcode: 0,
        rejectedAmbiguous: 0,
        rejectedShortcodeMismatch: 0,
        missedNoEntry: 0,
      },
      recentResolutions: [],
    },
    events: [],
  };
  try {
    globalThis.__FLUXNET_MSE_DIAG__ = diagState;
  } catch {
    // ignore
  }

  function syncDomDiagAttr() {
    try {
      if (typeof document !== "undefined" && document.documentElement?.dataset) {
        document.documentElement.dataset.fluxnetMseDiag = JSON.stringify({
          build: diagState.build,
          supersededPreviousBridge: diagState.supersededPreviousBridge,
          bridgeStarted: diagState.bridgeStarted,
          counts: diagState.counts,
          pipeline: diagState.pipeline,
          lastEvent: diagState.events[diagState.events.length - 1] || null,
        });
      }
    } catch {
      // ignore
    }
  }

  function diagLog(event, payload) {
    try {
      if (event === "createObjectURL") diagState.counts.createObjectURL += 1;
      else if (event === "addSourceBuffer") diagState.counts.addSourceBuffer += 1;
      else if (event === "removeSourceBuffer") diagState.counts.removeSourceBuffer += 1;
      else if (event === "index-bytes") diagState.counts.indexBytes += 1;
      else if (event === "index-progressive") diagState.counts.progressiveIndexed += 1;
      else if (event === "appendBuffer") {
        diagState.counts.appendCalls += 1;
        if (payload?.matchedUrl) diagState.counts.appendMatched += 1;
        else diagState.counts.appendNoMatch += 1;
      } else if (event === "emit-mapping") diagState.counts.mappingsEmitted += 1;
      else if (event === "reset-mapping") diagState.counts.resetsEmitted += 1;
      diagState.events.push({ at: Date.now(), event, payload });
      if (diagState.events.length > 40) diagState.events.shift();
      syncDomDiagAttr();
      if (nativeWarn) nativeWarn("[FluxNet-Diag][MSE]", event, payload);
    } catch {
      // ignore console errors
    }
  }

  diagLog("bridge-start", {
    build: diagState.build,
    path: typeof location !== "undefined" ? `${location.origin || ""}${location.pathname || ""}` : "",
  });

  function decodeInstagramEfgFromUrl(parsed) {
    const rawQuery = parsed.search.startsWith("?") ? parsed.search.slice(1) : parsed.search;
    const candidates = [];
    for (const segment of rawQuery.split("&")) {
      if (!segment) continue;
      const eq = segment.indexOf("=");
      const rawKey = eq >= 0 ? segment.slice(0, eq) : segment;
      const rawVal = eq >= 0 ? segment.slice(eq + 1) : "";
      let key = rawKey;
      try { key = decodeURIComponent(rawKey); } catch { /* ignore */ }
      if (key.toLowerCase() === "efg" && rawVal) {
        try { candidates.push(decodeURIComponent(rawVal)); } catch { /* ignore */ }
        candidates.push(rawVal);
        break;
      }
    }
    for (const candidate of candidates) {
      try {
        const normalized = candidate.trim().replace(/ /g, "+").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
        if (!normalized || normalized.length % 4 === 1) continue;
        const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const json = JSON.parse(new TextDecoder().decode(bytes));
        if (json && typeof json === "object") return json;
      } catch {
        // try next
      }
    }
    return null;
  }

  function extractAssetIdFromUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl, location.href);
      const efg = decodeInstagramEfgFromUrl(parsed);
      if (efg?.xpv_asset_id !== undefined && efg?.xpv_asset_id !== null && String(efg.xpv_asset_id).trim() !== "") {
        return String(efg.xpv_asset_id).trim();
      }
    } catch {
      // ignore
    }
    return "";
  }

  function stripInstagramByteRangeParams(rawUrl) {
    try {
      const parsed = new URL(rawUrl, location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (parsed.username || parsed.password) return null;
      const rawQuery = parsed.search.startsWith("?") ? parsed.search.slice(1) : parsed.search;
      if (!rawQuery) return parsed.href;
      const kept = [];
      for (const seg of rawQuery.split("&")) {
        if (!seg) continue;
        const rawKey = seg.split("=", 1)[0];
        let key = rawKey;
        try { key = decodeURIComponent(rawKey); } catch { /* ignore */ }
        const lower = key.toLowerCase();
        if (lower === "bytestart" || lower === "byteend") continue;
        kept.push(seg);
      }
      parsed.search = kept.length ? `?${kept.join("&")}` : "";
      return parsed.href;
    } catch {
      return null;
    }
  }

  function readMp4BoxHeader(bytes, offset, end) {
    if (!bytes || offset + 8 > end) return null;
    const size32 = (
      (bytes[offset] << 24)
      | (bytes[offset + 1] << 16)
      | (bytes[offset + 2] << 8)
      | bytes[offset + 3]
    ) >>> 0;
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    if (size32 === 0) {
      return { type, headerSize: 8, boxEnd: end, unbounded: true };
    }
    if (size32 === 1) {
      if (offset + 16 > end) return null;
      const hi = (
        (bytes[offset + 8] << 24)
        | (bytes[offset + 9] << 16)
        | (bytes[offset + 10] << 8)
        | bytes[offset + 11]
      ) >>> 0;
      const lo = (
        (bytes[offset + 12] << 24)
        | (bytes[offset + 13] << 16)
        | (bytes[offset + 14] << 8)
        | bytes[offset + 15]
      ) >>> 0;
      if (hi > 0x1fffff) return null;
      const largeSize = hi * 4294967296 + lo;
      if (largeSize < 16) return null;
      return { type, headerSize: 16, boxEnd: offset + largeSize, unbounded: false };
    }
    if (size32 < 8) return null;
    return { type, headerSize: 8, boxEnd: offset + size32, unbounded: false };
  }

  // Ground-truth ISO BMFF initialization-segment inspection:
  // Walks moov -> trak -> mdia -> hdlr and checks handler_type ('vide' vs 'soun').
  // Returns "muxed", "video-only", "audio-only", or null if complete moov+hdlr is absent.
  function inspectMp4InitTracks(bytes) {
    if (!bytes || bytes.byteLength < MIN_UNIQUE_BOX_BYTES) return null;
    const totalEnd = bytes.byteLength;
    let offset = 0;
    while (offset + 8 <= totalEnd) {
      const hdr = readMp4BoxHeader(bytes, offset, totalEnd);
      if (!hdr || hdr.boxEnd <= offset) break;
      if (hdr.type === "moov") {
        // Require the complete moov box so a truncated buffer never misses a second trak.
        if (hdr.unbounded || hdr.boxEnd > totalEnd) return null;
        let hasVideo = false;
        let hasAudio = false;
        let sawHdlr = false;
        let trakPos = offset + hdr.headerSize;
        while (trakPos + 8 <= hdr.boxEnd) {
          const trakHdr = readMp4BoxHeader(bytes, trakPos, hdr.boxEnd);
          if (!trakHdr || trakHdr.boxEnd <= trakPos || trakHdr.boxEnd > hdr.boxEnd) return null;
          if (trakHdr.type === "trak") {
            let mdiaPos = trakPos + trakHdr.headerSize;
            while (mdiaPos + 8 <= trakHdr.boxEnd) {
              const mdiaHdr = readMp4BoxHeader(bytes, mdiaPos, trakHdr.boxEnd);
              if (!mdiaHdr || mdiaHdr.boxEnd <= mdiaPos || mdiaHdr.boxEnd > trakHdr.boxEnd) break;
              if (mdiaHdr.type === "mdia") {
                let hdlrPos = mdiaPos + mdiaHdr.headerSize;
                while (hdlrPos + 8 <= mdiaHdr.boxEnd) {
                  const hdlrHdr = readMp4BoxHeader(bytes, hdlrPos, mdiaHdr.boxEnd);
                  if (!hdlrHdr || hdlrHdr.boxEnd <= hdlrPos || hdlrHdr.boxEnd > mdiaHdr.boxEnd) break;
                  if (hdlrHdr.type === "hdlr") {
                    const bodyStart = hdlrPos + hdlrHdr.headerSize;
                    if (bodyStart + 12 <= hdlrHdr.boxEnd) {
                      const handlerType = String.fromCharCode(
                        bytes[bodyStart + 8],
                        bytes[bodyStart + 9],
                        bytes[bodyStart + 10],
                        bytes[bodyStart + 11],
                      );
                      sawHdlr = true;
                      if (handlerType === "vide") hasVideo = true;
                      else if (handlerType === "soun") hasAudio = true;
                    }
                  }
                  hdlrPos = hdlrHdr.boxEnd;
                }
              }
              mdiaPos = mdiaHdr.boxEnd;
            }
          }
          trakPos = trakHdr.boxEnd;
        }
        if (!sawHdlr) return null;
        if (hasVideo && hasAudio) return "muxed";
        if (hasVideo) return "video-only";
        if (hasAudio) return "audio-only";
        return null;
      }
      if (hdr.boxEnd > totalEnd) break;
      offset = hdr.boxEnd;
    }
    return null;
  }

  function canonicalCdnIdentity(rawUrl) {
    try {
      const parsed = new URL(rawUrl, location.href);
      const efg = decodeInstagramEfgFromUrl(parsed);
      const assetId = efg?.xpv_asset_id !== undefined && efg?.xpv_asset_id !== null
        ? String(efg.xpv_asset_id)
        : "";
      parsed.search = "";
      parsed.hash = "";
      return assetId ? `${parsed.href}#asset=${assetId}` : parsed.href;
    } catch {
      return String(rawUrl || "");
    }
  }

  function rememberTrackKind(rawUrl, kind) {
    if (!rawUrl || !kind) return;
    const id = canonicalCdnIdentity(rawUrl);
    if (!id) return;
    trackKindByIdentity.delete(id);
    trackKindByIdentity.set(id, kind);
    if (trackKindByIdentity.size > MAX_FINGERPRINTS) {
      trackKindByIdentity.delete(trackKindByIdentity.keys().next().value);
    }
  }

  function hasActiveSeparateAudioBuffer(msState) {
    if (!msState) return false;
    recomputeMsBufferFlags(msState.msRef?.deref ? msState.msRef.deref() : null, msState);
    return Boolean(msState.hasAudioBuffer && msState.audioActiveInGeneration);
  }

  function classifyInstagramTrackUrlFallback(rawUrl, hasSeparateAudio = false) {
    let parsed;
    try {
      parsed = new URL(rawUrl, location.href);
    } catch {
      return "unknown";
    }
    const path = parsed.pathname.toLowerCase();
    if (path.includes("/m78/")) return "audio-only";
    const efg = decodeInstagramEfgFromUrl(parsed);
    const tag = typeof efg?.vencode_tag === "string" ? efg.vencode_tag.toLowerCase() : "";
    if (efg?.is_video_only === true) return "video-only";
    if (tag) {
      const hasVideoCodecOrRes = /(?:vp0?[89]|avc1|avc3|h264|hev1|hvc1|hevc|av01|progressive|(?:\b|_)(?:144|240|360|480|540|720|1080|1440|2160)p(?:\b|_)|_q[1-9]0\b)/i.test(tag);
      const hasAudioMarker = tag === "audio"
        || /(?:[._-]audio|audio[._-]|audio_?only|heaac|aac|opus|mp4a|vorbis)/i.test(tag);
      if (hasAudioMarker && !hasVideoCodecOrRes) return "audio-only";
      if (/(?:video_?only|no_?audio|mute)/i.test(tag)) return "video-only";
      const isDashVideoTag = /(?:^|[._-])dash[._-]/i.test(tag) && !tag.includes("progressive") && !hasAudioMarker;
      if (isDashVideoTag && hasSeparateAudio) return "video-only";
    }
    return "muxed";
  }

  // Primary classifier: prefers MP4 moov/trak/mdia/hdlr ground truth whenever
  // initialization bytes were observed, falling back to URL/MSE metadata only
  // when complete moov+hdlr bytes were not available.
  function classifyInstagramTrack(rawUrl, msState = null, bytes = null) {
    const directKind = bytes ? inspectMp4InitTracks(bytes) : null;
    if (directKind) {
      rememberTrackKind(rawUrl, directKind);
      return directKind;
    }
    const cachedKind = trackKindByIdentity.get(canonicalCdnIdentity(rawUrl));
    if (cachedKind) return cachedKind;
    return classifyInstagramTrackUrlFallback(rawUrl, hasActiveSeparateAudioBuffer(msState));
  }

  function isInstagramCdnVideoUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) return false;
    let parsed;
    try {
      parsed = new URL(rawUrl, location.href);
    } catch {
      return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    const isIgCdn = host === "cdninstagram.com" || host.endsWith(".cdninstagram.com")
      || host === "fbcdn.net" || host.endsWith(".fbcdn.net");
    if (!isIgCdn) return false;
    const path = parsed.pathname.toLowerCase();
    if (path.includes("/m78/") || NON_VIDEO_EXT_RE.test(path)) return false;
    if (classifyInstagramTrackUrlFallback(parsed.href, false) === "audio-only") return false;
    if (trackKindByIdentity.get(canonicalCdnIdentity(parsed.href)) === "audio-only") return false;
    return path.endsWith(".mp4") || path.endsWith(".webm")
      || path.includes("/m367/") || path.includes("/m69/")
      || path.includes("/v/t50") || path.includes("/v/t51") || path.includes("/v/t2/") || path.includes("/v/t16/");
  }

  function isInstagramApiJsonUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) return false;
    try {
      const parsed = new URL(rawUrl, location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
      if (host !== "instagram.com" && !host.endsWith(".instagram.com")) return false;
      const path = parsed.pathname.toLowerCase();
      return path.includes("/graphql") || path.includes("/api/v1/");
    } catch {
      return false;
    }
  }

  function rememberProgressiveEntry(map, key, entry) {
    if (!key || !entry) return;
    const existing = map.get(key);
    if (existing === AMBIGUOUS) return;
    if (existing) {
      const assetConflict = Boolean(existing.assetId && entry.assetId && existing.assetId !== entry.assetId);
      const shortcodeConflict = Boolean(existing.shortcode && entry.shortcode && existing.shortcode !== entry.shortcode);
      const sameUrlIdentity = canonicalCdnIdentity(existing.url) === canonicalCdnIdentity(entry.url);
      const hasSharedAnchor = (existing.assetId && existing.assetId === entry.assetId)
        || (existing.shortcode && existing.shortcode === entry.shortcode)
        || sameUrlIdentity;
      if (assetConflict || shortcodeConflict || !hasSharedAnchor) {
        map.set(key, AMBIGUOUS);
        return;
      }
      const existingArea = (existing.width || 0) * (existing.height || 0);
      const nextArea = (entry.width || 0) * (entry.height || 0);
      if (existingArea > nextArea) return;
    }
    map.delete(key);
    map.set(key, entry);
    if (map.size > MAX_PROGRESSIVE_ENTRIES) {
      map.delete(map.keys().next().value);
    }
  }

  function recordSampleCandidateProfile(profile) {
    if (diagState.pipeline.sampleCandidateProfiles.length < 10) {
      diagState.pipeline.sampleCandidateProfiles.push(profile);
    }
  }

  function sanitizePathStructure(rawUrl) {
    try {
      const parsed = new URL(rawUrl, location.href);
      const segs = parsed.pathname.split("/").filter(Boolean);
      return segs.slice(0, Math.max(1, segs.length - 1)).join("/");
    } catch {
      return "";
    }
  }

  function selectBestProgressiveVersion(versions) {
    if (!Array.isArray(versions) || !versions.length) return null;
    let best = null;
    let bestArea = -1;
    for (const candidate of versions) {
      diagState.pipeline.candidatesInspected += 1;
      if (!candidate || typeof candidate.url !== "string") {
        diagState.pipeline.candidateRejections.missingUrl += 1;
        continue;
      }
      const pathPrefix = sanitizePathStructure(candidate.url);
      let tagPreview = "";
      let hasAssetId = false;
      try {
        const p0 = new URL(candidate.url, location.href);
        const efg0 = decodeInstagramEfgFromUrl(p0);
        tagPreview = typeof efg0?.vencode_tag === "string" ? efg0.vencode_tag.slice(0, 80) : "";
        hasAssetId = efg0?.xpv_asset_id !== undefined && efg0?.xpv_asset_id !== null;
      } catch { /* ignore */ }

      if (!isInstagramCdnVideoUrl(candidate.url)) {
        diagState.pipeline.candidateRejections.notIgCdnVideoUrl += 1;
        recordSampleCandidateProfile({ accepted: false, reason: "notIgCdnVideoUrl", pathPrefix, vencodeTag: tagPreview, hasAssetId });
        continue;
      }
      const normalizedUrl = stripInstagramByteRangeParams(candidate.url);
      if (!normalizedUrl) {
        diagState.pipeline.candidateRejections.stripRangeFailed += 1;
        recordSampleCandidateProfile({ accepted: false, reason: "stripRangeFailed", pathPrefix, vencodeTag: tagPreview, hasAssetId });
        continue;
      }
      let parsed;
      try { parsed = new URL(normalizedUrl); } catch { continue; }
      const efg = decodeInstagramEfgFromUrl(parsed);
      const tag = typeof efg?.vencode_tag === "string" ? efg.vencode_tag.toLowerCase() : "";
      if (efg?.is_video_only === true) {
        diagState.pipeline.candidateRejections.isVideoOnlyFlag += 1;
        recordSampleCandidateProfile({ accepted: false, reason: "isVideoOnlyFlag", pathPrefix, vencodeTag: tagPreview, hasAssetId });
        continue;
      }
      if (tag && /(?:video_?only|no_?audio|mute)/i.test(tag)) {
        diagState.pipeline.candidateRejections.videoOnlyTag += 1;
        recordSampleCandidateProfile({ accepted: false, reason: "videoOnlyTag", pathPrefix, vencodeTag: tagPreview, hasAssetId });
        continue;
      }
      // Reject unmuxed DASH track tags inside video_versions; accept progressive or standard MP4.
      if (tag && /(?:^|[._-])dash[._-]/i.test(tag) && !tag.includes("progressive")) {
        diagState.pipeline.candidateRejections.dashTagWithoutProgressive += 1;
        recordSampleCandidateProfile({ accepted: false, reason: "dashTagWithoutProgressive", pathPrefix, vencodeTag: tagPreview, hasAssetId });
        continue;
      }
      if (classifyInstagramTrack(normalizedUrl, null, null) !== "muxed") {
        diagState.pipeline.candidateRejections.trackClassifierRejected += 1;
        recordSampleCandidateProfile({ accepted: false, reason: "trackClassifierRejected", pathPrefix, vencodeTag: tagPreview, hasAssetId });
        continue;
      }
      diagState.pipeline.candidatesAccepted += 1;
      const width = Number.isInteger(candidate.width) && candidate.width > 0 ? candidate.width : null;
      const height = Number.isInteger(candidate.height) && candidate.height > 0 ? candidate.height : null;
      recordSampleCandidateProfile({ accepted: true, reason: "ok", pathPrefix, vencodeTag: tagPreview, hasAssetId, width, height });
      const area = (width || 0) * (height || 0);
      if (area > bestArea) {
        bestArea = area;
        best = { url: normalizedUrl, width, height };
      }
    }
    return best;
  }

  function extractDashManifestLinks(manifestXml) {
    const assetIds = new Set();
    const dashIdentities = new Set();
    if (typeof manifestXml !== "string" || !manifestXml || manifestXml.length > MAX_DASH_MANIFEST_CHARS) {
      return { assetIds, dashIdentities };
    }
    const decodedXml = manifestXml
      .replace(/\\u0026/gi, "&")
      .replace(/&amp;/gi, "&")
      .replace(/\\\//g, "/");
    const matches = decodedXml.match(/https?:\/\/[^"<>\s\\]+/gi) || [];
    for (const rawUrl of matches) {
      if (!isInstagramCdnVideoUrl(rawUrl)) continue;
      dashIdentities.add(canonicalCdnIdentity(rawUrl));
      const aid = extractAssetIdFromUrl(rawUrl);
      if (aid) assetIds.add(aid);
    }
    return { assetIds, dashIdentities };
  }

  function indexMediaNode(obj) {
    if (!obj || typeof obj !== "object" || !Array.isArray(obj.video_versions)) return false;
    diagState.pipeline.videoVersionsArraysFound += 1;
    if (obj.video_versions.length === 0) {
      diagState.pipeline.videoVersionsEmptyArrays += 1;
      return false;
    }
    const best = selectBestProgressiveVersion(obj.video_versions);
    if (!best) return false;

    const progAssetId = extractAssetIdFromUrl(best.url);
    const { assetIds: dashAssetIds, dashIdentities } = extractDashManifestLinks(obj.video_dash_manifest);
    const nodeAssetId = (typeof obj.xpv_asset_id === "number" || typeof obj.xpv_asset_id === "string")
      && /^\d{5,32}$/.test(String(obj.xpv_asset_id).trim())
      ? String(obj.xpv_asset_id).trim()
      : "";
    const allAssetIds = new Set([progAssetId, nodeAssetId, ...dashAssetIds].filter(Boolean));
    const primaryAssetId = progAssetId || nodeAssetId || [...dashAssetIds][0] || "";

    const rawCode = typeof obj.code === "string"
      ? obj.code
      : (typeof obj.shortcode === "string" ? obj.shortcode : "");
    const shortcode = /^[A-Za-z0-9_-]{5,64}$/.test(rawCode) ? rawCode : "";
    const isCarousel = Array.isArray(obj.carousel_media) && obj.carousel_media.length > 0;

    if (progAssetId) diagState.pipeline.identitiesExtracted.withProgAssetId += 1;
    if (nodeAssetId) diagState.pipeline.identitiesExtracted.withNodeAssetId += 1;
    if (dashAssetIds.size > 0) diagState.pipeline.identitiesExtracted.withDashManifestAssetId += 1;
    if (dashIdentities.size > 0) diagState.pipeline.identitiesExtracted.withDashManifestUrls += 1;
    if (shortcode) diagState.pipeline.identitiesExtracted.withShortcode += 1;
    if (isCarousel) diagState.pipeline.identitiesExtracted.carouselNodes += 1;

    if (!allAssetIds.size && !dashIdentities.size && (!shortcode || isCarousel)) {
      diagState.pipeline.mediaNodesRejectedNoIdentity += 1;
      return false;
    }
    diagState.pipeline.mediaNodesIndexed += 1;

    const entry = {
      url: best.url,
      width: best.width,
      height: best.height,
      assetId: primaryAssetId,
      shortcode: isCarousel ? "" : shortcode,
    };

    for (const aid of allAssetIds) {
      rememberProgressiveEntry(progressiveByAssetId, aid, entry);
    }
    for (const dashId of dashIdentities) {
      rememberProgressiveEntry(progressiveByDashIdentity, dashId, entry);
    }
    if (shortcode && !isCarousel) {
      rememberProgressiveEntry(progressiveByShortcode, shortcode, entry);
    }

    diagLog("index-progressive", {
      hasAssetId: Boolean(primaryAssetId),
      dashLinks: dashIdentities.size,
      hasShortcode: Boolean(entry.shortcode),
      width: entry.width,
      height: entry.height,
      url: safeUrlTag(entry.url),
    });
    return true;
  }

  function walkJsonForVideoVersions(root) {
    if (!root || typeof root !== "object") return 0;
    let indexedCount = 0;
    let visited = 0;
    const stack = [{ node: root, depth: 0 }];
    while (stack.length > 0 && visited < MAX_JSON_WALK_NODES) {
      const { node, depth } = stack.pop();
      if (!node || typeof node !== "object") continue;
      if (depth > MAX_JSON_WALK_DEPTH) {
        diagState.pipeline.walkMaxDepthHit += 1;
        continue;
      }
      visited += 1;
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i -= 1) {
          const item = node[i];
          if (item && typeof item === "object") stack.push({ node: item, depth: depth + 1 });
        }
        continue;
      }
      if (Array.isArray(node.video_versions)) {
        if (indexMediaNode(node)) indexedCount += 1;
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === "object") {
          stack.push({ node: value, depth: depth + 1 });
        }
      }
    }
    if (stack.length > 0 && visited >= MAX_JSON_WALK_NODES) {
      diagState.pipeline.walkNodeLimitHit += 1;
    }
    syncDomDiagAttr();
    return indexedCount;
  }

  // Read-only unbounded shadow audit: inspects JSON payloads WITHOUT the 28-depth
  // or 25,000-node limits and checks both video_versions AND dash_info/video_dash_manifest
  // nodes so we know with certainty whether Instagram omitted video_versions or
  // whether Phase A.1's limits/field paths missed them. Does NOT mutate mappings.
  function runShadowUnboundedJsonAudit(root, origin) {
    try {
      if (!root || typeof root !== "object") return;
      const seen = new WeakSet();
      const stack = [{ node: root, depth: 0 }];
      let visited = 0;
      const HARD_CAP = 300_000;
      while (stack.length > 0 && visited < HARD_CAP) {
        const { node, depth } = stack.pop();
        if (!node || typeof node !== "object" || seen.has(node)) continue;
        seen.add(node);
        visited += 1;
        if (Array.isArray(node)) {
          for (let i = node.length - 1; i >= 0; i -= 1) {
            const item = node[i];
            if (item && typeof item === "object") stack.push({ node: item, depth: depth + 1 });
          }
          continue;
        }
        const hasVV = Object.prototype.hasOwnProperty.call(node, "video_versions");
        const vvArray = Array.isArray(node.video_versions) ? node.video_versions : null;
        const hasTopDash = typeof node.video_dash_manifest === "string" && node.video_dash_manifest.length > 0;
        const hasNestedDash = Boolean(node.dash_info && typeof node.dash_info.video_dash_manifest === "string" && node.dash_info.video_dash_manifest.length > 0);
        const hasAltDash = typeof node.dash_manifest === "string" && node.dash_manifest.length > 0;

        if (hasVV || hasTopDash || hasNestedDash || hasAltDash) {
          const audit = diagState.pipeline.shadowUnboundedAudit;
          if (vvArray && vvArray.length > 0) {
            audit.nodesWithVideoVersionsNonEmpty += 1;
            if (depth > MAX_JSON_WALK_DEPTH) audit.foundBeyondDepth28 += 1;
            if (visited > MAX_JSON_WALK_NODES) audit.foundBeyondNode25k += 1;
            if (audit.observedDepths.length < 12) audit.observedDepths.push(depth);
            if (audit.observedVisitedCounts.length < 12) audit.observedVisitedCounts.push(visited);
          } else if (vvArray && vvArray.length === 0) {
            audit.nodesWithVideoVersionsEmpty += 1;
          } else if (hasTopDash || hasNestedDash || hasAltDash) {
            audit.nodesWithDashManifestOnly += 1;
          }
          if (audit.sampleNodeShapes.length < 10) {
            const sampleVv = vvArray && vvArray[0] && typeof vvArray[0].url === "string" ? vvArray[0] : null;
            let sampleTag = "";
            let sampleProgAssetHash = "";
            if (sampleVv) {
              try {
                const efg = decodeInstagramEfgFromUrl(new URL(sampleVv.url, location.href));
                sampleTag = typeof efg?.vencode_tag === "string" ? efg.vencode_tag.slice(0, 80) : "";
                if (efg?.xpv_asset_id != null) sampleProgAssetHash = safeShortHash(String(efg.xpv_asset_id));
              } catch { /* ignore */ }
            }
            const manifestStr = hasTopDash
              ? node.video_dash_manifest
              : (hasNestedDash ? node.dash_info.video_dash_manifest : (hasAltDash ? node.dash_manifest : ""));
            const { assetIds: manifestAssetIds } = extractDashManifestLinks(manifestStr);
            audit.sampleNodeShapes.push({
              origin,
              depth,
              visitedAtHit: visited,
              vvType: vvArray ? `array(${vvArray.length})` : typeof node.video_versions,
              hasTopDash,
              hasNestedDashInfo: hasNestedDash,
              hasAltDash,
              hasCode: typeof node.code === "string",
              hasShortcode: typeof node.shortcode === "string",
              hasPk: node.pk != null,
              sampleDir: sampleVv ? sanitizePathStructure(sampleVv.url) : "",
              sampleDims: sampleVv ? `${sampleVv.width || "?"}x${sampleVv.height || "?"}` : "",
              sampleVencodeTag: sampleTag,
              progAssetHash: sampleProgAssetHash,
              dashAssetHashes: [...manifestAssetIds].slice(0, 3).map((id) => safeShortHash(id)),
            });
          }
        }
        for (const value of Object.values(node)) {
          if (value && typeof value === "object") {
            stack.push({ node: value, depth: depth + 1 });
          }
        }
      }
    } catch {
      // ignore audit errors
    }
  }

  function emitPipelineReport(trigger) {
    try {
      syncDomDiagAttr();
      const summary = {
        trigger,
        counts: diagState.counts,
        pipeline: diagState.pipeline,
      };
      if (nativeWarn) nativeWarn("[FluxNet-Diag][Pipeline-Report]", summary);
      document.dispatchEvent(new CustomEvent("fluxnet:mse-diag-report", { detail: summary }));
    } catch {
      // ignore
    }
  }

  function inspectJsonPayloadText(rawText, origin = "json") {
    try {
      if (typeof rawText !== "string" || rawText.length < 20 || rawText.length > MAX_JSON_SCAN_BYTES) return;
      const hasVV = rawText.includes("video_versions");
      const hasDash = rawText.includes("video_dash_manifest") || rawText.includes("dash_manifest");
      if (!hasVV && !hasDash) return;
      if (origin === "api" && hasVV) diagState.pipeline.apiResponsesWithVideoVersionsText += 1;
      const trimmed = rawText.trimStart();
      const clean = trimmed.startsWith("for (;;);") ? trimmed.slice(9) : trimmed;
      let parsed;
      try {
        parsed = JSON.parse(clean);
        diagState.pipeline.jsonParseOk += 1;
      } catch {
        diagState.pipeline.jsonParseFailed += 1;
        syncDomDiagAttr();
        return;
      }
      runShadowUnboundedJsonAudit(parsed, origin);
      const indexed = hasVV ? walkJsonForVideoVersions(parsed) : 0;
      diagLog("json-scan-result", {
        origin,
        hasVV,
        hasDash,
        indexed,
        shadowAudit: diagState.pipeline.shadowUnboundedAudit,
      });
      emitPipelineReport(`json-${origin}`);
      if (indexed > 0) {
        upgradePendingVideoOnlyMappings();
      }
    } catch {
      // ignore non-JSON or malformed payloads
    }
  }

  function scanJsonScriptElements(root = document) {
    try {
      if (!root || typeof root.querySelectorAll !== "function") return;
      const jsonScripts = root.querySelectorAll('script[type="application/json"]');
      for (const script of jsonScripts) {
        if (scannedScriptElements.has(script)) continue;
        const text = script.textContent || "";
        if (!text) continue;
        scannedScriptElements.add(script);
        diagState.pipeline.ssrScriptsTotal += 1;
        const hasVV = text.includes("video_versions");
        const hasDash = text.includes("video_dash_manifest") || text.includes("dash_manifest");
        if (hasVV) diagState.pipeline.ssrScriptsWithVideoVersionsText += 1;
        if (hasDash) diagState.pipeline.ssrScriptsWithDashManifestText += 1;
        if (hasVV || hasDash) {
          inspectJsonPayloadText(text, "ssr-script");
        }
      }
      const otherScripts = root.querySelectorAll('script:not([type="application/json"])');
      for (const script of otherScripts) {
        if (scannedScriptElements.has(script)) continue;
        const text = script.textContent || "";
        if (!text) continue;
        scannedScriptElements.add(script);
        if (text.includes("video_versions")) {
          diagState.pipeline.nonJsonScriptsWithVideoVersionsText += 1;
        }
      }
      syncDomDiagAttr();
    } catch {
      // ignore DOM access errors
    }
  }

  function parseShortcodeFromInstagramHref(href) {
    try {
      const parsed = new URL(href, location.href);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
      if (host !== "instagram.com" && !host.endsWith(".instagram.com")) return "";
      const segs = parsed.pathname.split("/").filter(Boolean);
      if (segs.length >= 2 && ["reel", "reels", "p", "tv"].includes(segs[0].toLowerCase())) {
        return /^[A-Za-z0-9_-]{5,64}$/.test(segs[1]) ? segs[1] : "";
      }
      if (segs.length >= 3 && ["reel", "reels", "p", "tv"].includes(segs[1].toLowerCase())) {
        return /^[A-Za-z0-9_-]{5,64}$/.test(segs[2]) ? segs[2] : "";
      }
    } catch {
      // ignore
    }
    return "";
  }

  // Strictly extracts a post shortcode for a blob URL ONLY when unambiguously
  // scoped to a single-video container (or a single-video permalink document).
  // Never reads window.location on multi-video feeds/Reels scrollers where
  // preloaded off-screen videos coexist with the active URL.
  function findSingleVideoShortcodeForBlob(blobUrl) {
    try {
      if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return "";
      const allVideos = [...document.querySelectorAll("video")];
      const matches = allVideos.filter((v) => v.currentSrc === blobUrl || v.src === blobUrl);
      if (matches.length !== 1) return "";
      const video = matches[0];
      if (typeof video.closest === "function") {
        const container = video.closest("article") || video.closest('[role="presentation"]');
        if (container && typeof container.querySelectorAll === "function") {
          if (container.querySelectorAll("video").length > 1) return "";
          const links = container.querySelectorAll('a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"], a[href*="/tv/"]');
          for (const link of links) {
            const code = parseShortcodeFromInstagramHref(link.href || link.getAttribute?.("href") || "");
            if (code) return code;
          }
        }
      }
      if (allVideos.length === 1 && typeof location?.href === "string") {
        return parseShortcodeFromInstagramHref(location.href);
      }
    } catch {
      // ignore
    }
    return "";
  }

  function recordResolutionDiag(trace) {
    diagState.pipeline.recentResolutions.push(trace);
    if (diagState.pipeline.recentResolutions.length > 12) {
      diagState.pipeline.recentResolutions.shift();
    }
    diagLog("progressive-resolve", trace);
  }

  function resolveProgressiveForDashStream(dashUrl, domShortcode = "") {
    if (!initialScriptsScanned) {
      initialScriptsScanned = true;
      scanJsonScriptElements();
    }
    diagState.pipeline.resolutionAttempts.total += 1;
    const assetId = extractAssetIdFromUrl(dashUrl);
    const dashId = canonicalCdnIdentity(dashUrl);
    const baseTrace = {
      assetHash: assetId ? safeShortHash(assetId) : "",
      dashHash: dashId ? safeShortHash(dashId) : "",
      domShortcodeHash: domShortcode ? safeShortHash(domShortcode) : "",
      catalogSizes: {
        byAsset: progressiveByAssetId.size,
        byDash: progressiveByDashIdentity.size,
        byShortcode: progressiveByShortcode.size,
      },
    };

    const byAsset = assetId ? progressiveByAssetId.get(assetId) : undefined;
    const byDash = dashId ? progressiveByDashIdentity.get(dashId) : undefined;
    if (byAsset === AMBIGUOUS || byDash === AMBIGUOUS) {
      diagState.pipeline.resolutionAttempts.rejectedAmbiguous += 1;
      recordResolutionDiag({ ...baseTrace, outcome: "rejected-ambiguous" });
      return null;
    }

    if (byAsset && byDash && canonicalCdnIdentity(byAsset.url) !== canonicalCdnIdentity(byDash.url)) {
      diagState.pipeline.resolutionAttempts.rejectedAmbiguous += 1;
      recordResolutionDiag({ ...baseTrace, outcome: "rejected-asset-dash-conflict" });
      return null;
    }

    const directHit = byAsset || byDash || null;
    if (directHit) {
      if (domShortcode && directHit.shortcode && domShortcode !== directHit.shortcode) {
        diagState.pipeline.resolutionAttempts.rejectedShortcodeMismatch += 1;
        recordResolutionDiag({ ...baseTrace, outcome: "rejected-shortcode-mismatch" });
        return null;
      }
      if (byAsset) diagState.pipeline.resolutionAttempts.matchedByAssetId += 1;
      else diagState.pipeline.resolutionAttempts.matchedByDashUrl += 1;
      recordResolutionDiag({ ...baseTrace, outcome: byAsset ? "matched-asset-id" : "matched-dash-url", width: directHit.width, height: directHit.height });
      return directHit;
    }

    // Secondary match by shortcode ONLY when the DASH stream itself carried no
    // conflicting assetId and the shortcode maps uniquely to one non-carousel video.
    if (!assetId && domShortcode) {
      const byCode = progressiveByShortcode.get(domShortcode);
      if (byCode === AMBIGUOUS) {
        diagState.pipeline.resolutionAttempts.rejectedAmbiguous += 1;
        recordResolutionDiag({ ...baseTrace, outcome: "rejected-shortcode-ambiguous" });
        return null;
      }
      if (byCode) {
        diagState.pipeline.resolutionAttempts.matchedByShortcode += 1;
        recordResolutionDiag({ ...baseTrace, outcome: "matched-shortcode", width: byCode.width, height: byCode.height });
        return byCode;
      }
    }
    diagState.pipeline.resolutionAttempts.missedNoEntry += 1;
    recordResolutionDiag({
      ...baseTrace,
      outcome: assetId && domShortcode && progressiveByShortcode.has(domShortcode)
        ? "missed-asset-id-blocked-shortcode-fallback"
        : "missed-no-entry",
    });
    return null;
  }

  function getOrCreateMsState(ms) {
    let state = mediaSourceState.get(ms);
    if (!state) {
      state = {
        msId: `ms-${nextMediaSourceId++}`,
        msRef: typeof WeakRef === "function" ? new WeakRef(ms) : null,
        blobUrls: new Set(),
        sourceBuffers: new Set(),
        generation: 1,
        hasVideoBuffer: false,
        hasAudioBuffer: false,
        audioActiveInGeneration: false,
        currentCanonicalId: null,
        ambiguous: false,
      };
      mediaSourceState.set(ms, state);
    }
    return state;
  }

  function recomputeMsBufferFlags(ms, state) {
    if (!state) return;
    if (ms && ms.sourceBuffers && typeof ms.sourceBuffers.length === "number") {
      const liveBuffers = new Set();
      for (let i = 0; i < ms.sourceBuffers.length; i += 1) {
        liveBuffers.add(ms.sourceBuffers[i]);
      }
      for (const tracked of [...state.sourceBuffers]) {
        if (!liveBuffers.has(tracked)) {
          state.sourceBuffers.delete(tracked);
        }
      }
    }
    let hasVideo = false;
    let hasAudio = false;
    for (const sb of state.sourceBuffers) {
      const info = sourceBufferInfo.get(sb);
      if (!info) continue;
      if (info.isAudio) hasAudio = true;
      else hasVideo = true;
    }
    state.hasVideoBuffer = hasVideo;
    state.hasAudioBuffer = hasAudio;
    if (!hasAudio) {
      state.audioActiveInGeneration = false;
    }
  }

  function invalidateBlobUrl(blobUrl, generation, reason) {
    if (!blobUrl) return;
    const hadMapping = blobUrlToMapping.delete(blobUrl);
    diagLog("reset-mapping", {
      blobHash: safeShortHash(blobUrl),
      generation,
      reason,
      hadMapping,
    });
    try {
      document.dispatchEvent(new CustomEvent("fluxnet:mse-blob-reset", {
        detail: { blobUrl, generation, reason },
      }));
    } catch {
      // ignore dispatch failures
    }
  }

  function invalidateMediaSource(ms, reason, markAmbiguous = false) {
    const state = mediaSourceState.get(ms);
    if (!state) return;
    state.generation += 1;
    state.currentCanonicalId = null;
    state.ambiguous = markAmbiguous;
    if (reason === "sourceclose") {
      state.sourceBuffers.clear();
      state.hasVideoBuffer = false;
      state.hasAudioBuffer = false;
      state.audioActiveInGeneration = false;
    } else {
      recomputeMsBufferFlags(ms, state);
      state.audioActiveInGeneration = false;
    }
    for (const blobUrl of state.blobUrls) {
      invalidateBlobUrl(blobUrl, state.generation, reason);
    }
  }

  // 128-bit (four 32-bit FNV-1a lanes) content fingerprint over a fixed window.
  function hashWindow128(bytes, start, availableLength) {
    if (!bytes || availableLength < MIN_UNIQUE_BOX_BYTES || start + MIN_UNIQUE_BOX_BYTES > bytes.byteLength) {
      return "";
    }
    const windowLen = Math.min(availableLength, bytes.byteLength - start, MAX_BOX_HASH_BYTES);
    if (windowLen < MIN_UNIQUE_BOX_BYTES) return "";
    const end = start + windowLen;
    let h0 = 0x811c9dc5;
    let h1 = 0x9e3779b1;
    let h2 = 0x85ebca77;
    let h3 = 0xc2b2ae3d;
    for (let i = start; i < end; i += 1) {
      const b = bytes[i];
      h0 = Math.imul(h0 ^ b, 0x01000193) >>> 0;
      h1 = Math.imul(h1 ^ ((b + (i - start)) & 0xff), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ ((b ^ ((i - start) >>> 1)) & 0xff), 0x01000193) >>> 0;
      h3 = Math.imul(h3 ^ ((b + ((i - start) * 3)) & 0xff), 0x01000193) >>> 0;
    }
    return `${windowLen}:${h0.toString(16).padStart(8, "0")}${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}${h3.toString(16).padStart(8, "0")}`;
  }

  function rememberFingerprint(key, url) {
    if (!key) return;
    const existing = fingerprintToUrl.get(key);
    if (existing === AMBIGUOUS) return;
    if (existing && canonicalCdnIdentity(existing) !== canonicalCdnIdentity(url)) {
      fingerprintToUrl.set(key, AMBIGUOUS);
      return;
    }
    fingerprintToUrl.delete(key);
    fingerprintToUrl.set(key, url);
    if (fingerprintToUrl.size > MAX_FINGERPRINTS) {
      fingerprintToUrl.delete(fingerprintToUrl.keys().next().value);
    }
  }

  function extractBoxFingerprints(bytes) {
    const keys = [];
    if (!bytes || bytes.byteLength < MIN_UNIQUE_BOX_BYTES) return keys;
    const limit = Math.min(bytes.byteLength, MAX_CLONE_SCAN_BYTES);
    let offset = 0;
    let sawMp4Box = false;
    while (offset + 8 <= limit) {
      const hdr = readMp4BoxHeader(bytes, offset, limit);
      const boxType = hdr ? hdr.type : "";
      if (boxType === "ftyp" || UNIQUE_MP4_BOX_TYPES.has(boxType)) {
        sawMp4Box = true;
      } else if (offset === 0) {
        // Does not start at a top-level MP4 box boundary (mid-mdat byte range).
        break;
      }
      if (!hdr) break;
      if (UNIQUE_MP4_BOX_TYPES.has(boxType)) {
        const available = !hdr.unbounded ? Math.min(hdr.boxEnd - offset, limit - offset) : (limit - offset);
        const key = hashWindow128(bytes, offset, available);
        if (key) keys.push(`${boxType}:${key}`);
      }
      if (hdr.unbounded || hdr.boxEnd <= offset) break;
      offset = hdr.boxEnd;
    }
    if (!sawMp4Box) {
      const rawKey = hashWindow128(bytes, 0, limit);
      if (rawKey) keys.push(`raw:${rawKey}`);
    }
    return keys;
  }

  function indexBufferBytes(bytes, url, source = "unknown") {
    const detectedTrackKind = inspectMp4InitTracks(bytes);
    if (detectedTrackKind) {
      rememberTrackKind(url, detectedTrackKind);
    }
    if (detectedTrackKind === "audio-only") {
      return;
    }
    const keys = extractBoxFingerprints(bytes);
    for (const key of keys) {
      rememberFingerprint(key, url);
    }
    diagLog("index-bytes", {
      source,
      url: safeUrlTag(url),
      byteLength: bytes?.byteLength || 0,
      initTrackKind: detectedTrackKind,
      boxes: keys.map((k) => k.split(":", 1)[0]),
      fingerprints: keys.slice(0, 4),
    });
  }

  function lookupUrlForBytes(bytes) {
    if (!bytes || bytes.byteLength < MIN_UNIQUE_BOX_BYTES) {
      return { url: null, matchSource: "too-short", keys: [] };
    }
    if (bytes.buffer && arrayBufferToUrl.has(bytes.buffer)) {
      return { url: arrayBufferToUrl.get(bytes.buffer), matchSource: "weakmap", keys: [] };
    }
    const keys = extractBoxFingerprints(bytes);
    const matchedUrls = new Set();
    let sawAmbiguous = false;
    for (const key of keys) {
      const hit = fingerprintToUrl.get(key);
      if (hit === AMBIGUOUS) {
        sawAmbiguous = true;
        continue;
      }
      if (typeof hit === "string") {
        // Refresh LRU position so active looping Reels never evict their own segments.
        fingerprintToUrl.delete(key);
        fingerprintToUrl.set(key, hit);
        matchedUrls.add(hit);
      }
    }
    if (matchedUrls.size === 1 && !sawAmbiguous) {
      return { url: [...matchedUrls][0], matchSource: "fingerprint", keys };
    }
    if (matchedUrls.size > 1 && !sawAmbiguous) {
      const identities = new Set([...matchedUrls].map(canonicalCdnIdentity));
      if (identities.size === 1) {
        return { url: [...matchedUrls][0], matchSource: "fingerprint-same-cdn", keys };
      }
      return { url: null, matchSource: "multi-url-conflict", keys };
    }
    return { url: null, matchSource: sawAmbiguous ? "ambiguous-poisoned" : "no-match", keys };
  }

  function emitMapping(msState, blobUrl, rawStreamUrl, bytes = null) {
    if (!blobUrl || !rawStreamUrl || !msState) return;
    const rawTrackKind = classifyInstagramTrack(rawStreamUrl, msState, bytes);
    if (rawTrackKind === "audio-only") return;

    const streamCanonicalId = canonicalCdnIdentity(rawStreamUrl);
    const streamAssetId = extractAssetIdFromUrl(rawStreamUrl);
    if (msState.currentCanonicalId && msState.currentCanonicalId !== streamCanonicalId) {
      // Distinguish same-Reel ABR quality switch (same xpv_asset_id) vs new Reel:
      // both advance generation so overlays safely accept the reverified URL.
      const prevAssetMatch = /#asset=(.+)$/.exec(msState.currentCanonicalId);
      const prevAssetId = prevAssetMatch ? prevAssetMatch[1] : "";
      msState.generation += 1;
      if (!streamAssetId || !prevAssetId || streamAssetId !== prevAssetId) {
        recomputeMsBufferFlags(msState.msRef?.deref ? msState.msRef.deref() : null, msState);
      }
    }
    msState.currentCanonicalId = streamCanonicalId;
    msState.ambiguous = false;

    let effectiveUrl = rawStreamUrl;
    let effectiveTrackKind = rawTrackKind;
    let width = null;
    let height = null;
    let resolvedShortcode = "";
    let sourceOrigin = "mse-stream";

    if (rawTrackKind === "video-only") {
      const domShortcode = findSingleVideoShortcodeForBlob(blobUrl);
      const progressive = resolveProgressiveForDashStream(rawStreamUrl, domShortcode);
      if (progressive) {
        effectiveUrl = progressive.url;
        effectiveTrackKind = "muxed";
        width = progressive.width;
        height = progressive.height;
        resolvedShortcode = progressive.shortcode || domShortcode || "";
        sourceOrigin = "progressive-video-versions";
      }
    }

    const existing = blobUrlToMapping.get(blobUrl);
    if (existing
      && existing.generation === msState.generation
      && canonicalCdnIdentity(existing.mediaUrl) === canonicalCdnIdentity(effectiveUrl)
      && existing.trackKind === effectiveTrackKind) {
      return;
    }

    const record = {
      blobUrl,
      mediaUrl: effectiveUrl,
      mseStreamUrl: rawStreamUrl,
      mseStreamVideoOnly: rawTrackKind === "video-only",
      assetId: streamAssetId || extractAssetIdFromUrl(effectiveUrl) || "",
      shortcode: resolvedShortcode,
      width,
      height,
      generation: msState.generation,
      trackKind: effectiveTrackKind,
      sourceOrigin,
      msId: msState.msId,
    };
    blobUrlToMapping.delete(blobUrl);
    blobUrlToMapping.set(blobUrl, record);
    if (blobUrlToMapping.size > MAX_BLOB_MAPPINGS) {
      blobUrlToMapping.delete(blobUrlToMapping.keys().next().value);
    }
    diagLog("emit-mapping", {
      msId: msState.msId,
      generation: record.generation,
      trackKind: record.trackKind,
      sourceOrigin: record.sourceOrigin,
      blobHash: safeShortHash(blobUrl),
      previousUrl: existing ? safeUrlTag(existing.mediaUrl) : null,
      mediaUrl: safeUrlTag(effectiveUrl),
    });
    try {
      document.dispatchEvent(new CustomEvent("fluxnet:mse-video-source", {
        detail: { ...record },
      }));
    } catch {
      // ignore dispatch failures
    }
  }

  function upgradePendingVideoOnlyMappings() {
    for (const [blobUrl, existing] of [...blobUrlToMapping.entries()]) {
      if (!existing || existing.trackKind !== "video-only" || !existing.mseStreamUrl) continue;
      const ms = blobUrlToMs.get(blobUrl);
      const msState = ms ? mediaSourceState.get(ms) : null;
      if (!msState || msState.ambiguous) continue;
      const domShortcode = findSingleVideoShortcodeForBlob(blobUrl);
      const progressive = resolveProgressiveForDashStream(existing.mseStreamUrl, domShortcode);
      if (progressive) {
        msState.generation += 1;
        emitMapping(msState, blobUrl, existing.mseStreamUrl, null);
      }
    }
  }

  function recheckFallbackMappingsOnAudioActive(msState) {
    if (!msState) return;
    for (const blobUrl of msState.blobUrls) {
      const existing = blobUrlToMapping.get(blobUrl);
      if (!existing || existing.trackKind !== "muxed" || existing.sourceOrigin === "progressive-video-versions") {
        continue;
      }
      const streamUrl = existing.mseStreamUrl || existing.mediaUrl;
      // Only downgrade if no moov+hdlr ground truth proved the stream muxed.
      if (trackKindByIdentity.get(canonicalCdnIdentity(streamUrl)) === "muxed") {
        continue;
      }
      const updatedKind = classifyInstagramTrack(streamUrl, msState, null);
      if (updatedKind === "video-only") {
        emitMapping(msState, blobUrl, streamUrl, null);
      }
    }
  }

  function inspectClonedResponse(clone, url) {
    try {
      if (clone.body && typeof clone.body.getReader === "function") {
        const reader = clone.body.getReader();
        const chunks = [];
        let total = 0;
        const pump = () => reader.read().then(({ done, value }) => {
          if (value && value.byteLength) {
            chunks.push(value);
            total += value.byteLength;
          }
          if (done || total >= MAX_CLONE_SCAN_BYTES) {
            try { void reader.cancel(); } catch { /* ignore */ }
            const merged = new Uint8Array(Math.min(total, MAX_CLONE_SCAN_BYTES));
            let pos = 0;
            for (const chunk of chunks) {
              const take = Math.min(chunk.byteLength, merged.byteLength - pos);
              if (take <= 0) break;
              merged.set(chunk.subarray(0, take), pos);
              pos += take;
            }
            indexBufferBytes(merged, url, "fetch-stream");
            return;
          }
          return pump();
        }).catch(() => {});
        void pump();
      } else if (typeof clone.arrayBuffer === "function") {
        void clone.arrayBuffer().then((buf) => {
          indexBufferBytes(new Uint8Array(buf), url, "fetch-clone-arrayBuffer");
        }).catch(() => {});
      }
    } catch {
      // never interfere with page fetch
    }
  }

  function inspectClonedJsonResponse(clone) {
    try {
      if (typeof clone.text === "function") {
        diagState.pipeline.apiResponsesInspected += 1;
        void clone.text().then((text) => {
          inspectJsonPayloadText(text, "api");
        }).catch(() => {});
      }
    } catch {
      // never interfere with page fetch
    }
  }

  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const originalCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function fluxnetCreateObjectURL(obj) {
      const result = originalCreateObjectURL(obj);
      try {
        if (typeof MediaSource !== "undefined" && obj instanceof MediaSource && typeof result === "string") {
          const state = getOrCreateMsState(obj);
          state.blobUrls.add(result);
          blobUrlToMs.set(result, obj);
          if (blobUrlToMs.size > MAX_BLOB_MAPPINGS * 2) {
            blobUrlToMs.delete(blobUrlToMs.keys().next().value);
          }
          if (typeof obj.addEventListener === "function") {
            obj.addEventListener("sourceclose", () => {
              try { invalidateMediaSource(obj, "sourceclose"); } catch { /* ignore */ }
            }, { once: true });
          }
          diagLog("createObjectURL", { msId: state.msId, generation: state.generation, blobHash: safeShortHash(result) });
        }
      } catch {
        // explicit playback pass-through
      }
      return result;
    };
  }

  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    const originalRevokeObjectURL = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = function fluxnetRevokeObjectURL(blobUrl) {
      try {
        if (typeof blobUrl === "string") {
          const ms = blobUrlToMs.get(blobUrl);
          const state = ms ? mediaSourceState.get(ms) : null;
          if (state) {
            state.generation += 1;
            state.blobUrls.delete(blobUrl);
          }
          blobUrlToMs.delete(blobUrl);
          invalidateBlobUrl(blobUrl, state ? state.generation : 0, "revokeObjectURL");
        }
      } catch {
        // explicit pass-through
      }
      return originalRevokeObjectURL(blobUrl);
    };
  }

  if (typeof MediaSource !== "undefined" && MediaSource.prototype) {
    if (typeof MediaSource.prototype.addSourceBuffer === "function") {
      const originalAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
      MediaSource.prototype.addSourceBuffer = function fluxnetAddSourceBuffer(mimeType) {
        const sb = originalAddSourceBuffer.call(this, mimeType);
        try {
          const state = getOrCreateMsState(this);
          const sbId = `sb-${nextSourceBufferId++}`;
          const mimeStr = String(mimeType || "");
          const isAudio = /^audio\//i.test(mimeStr.trim());
          sourceBufferInfo.set(sb, {
            mediaSource: this,
            msId: state.msId,
            sbId,
            mimeType: mimeStr,
            isAudio,
          });
          state.sourceBuffers.add(sb);
          recomputeMsBufferFlags(this, state);
          if (isAudio) {
            state.audioActiveInGeneration = true;
            recheckFallbackMappingsOnAudioActive(state);
          }
          diagLog("addSourceBuffer", { msId: state.msId, sbId, mimeType: mimeStr, isAudio });
        } catch {
          // explicit playback pass-through
        }
        return sb;
      };
    }

    if (typeof MediaSource.prototype.removeSourceBuffer === "function") {
      const originalRemoveSourceBuffer = MediaSource.prototype.removeSourceBuffer;
      MediaSource.prototype.removeSourceBuffer = function fluxnetRemoveSourceBuffer(sb) {
        const result = originalRemoveSourceBuffer.call(this, sb);
        try {
          const state = mediaSourceState.get(this);
          if (state) {
            state.sourceBuffers.delete(sb);
            recomputeMsBufferFlags(this, state);
          }
          const info = sourceBufferInfo.get(sb);
          sourceBufferInfo.delete(sb);
          diagLog("removeSourceBuffer", {
            msId: state?.msId || "",
            sbId: info?.sbId || "",
            hasAudioBuffer: state?.hasAudioBuffer ?? false,
          });
        } catch {
          // explicit playback pass-through
        }
        return result;
      };
    }
  }

  if (typeof SourceBuffer !== "undefined" && SourceBuffer.prototype) {
    if (typeof SourceBuffer.prototype.abort === "function") {
      const originalAbort = SourceBuffer.prototype.abort;
      SourceBuffer.prototype.abort = function fluxnetSourceBufferAbort(...args) {
        try {
          const info = sourceBufferInfo.get(this);
          if (info && !info.isAudio) {
            invalidateMediaSource(info.mediaSource, "sourcebuffer-abort");
          }
        } catch {
          // explicit playback pass-through
        }
        return originalAbort.apply(this, args);
      };
    }

    if (typeof SourceBuffer.prototype.remove === "function") {
      const originalRemove = SourceBuffer.prototype.remove;
      SourceBuffer.prototype.remove = function fluxnetSourceBufferRemove(start, end, ...rest) {
        try {
          const info = sourceBufferInfo.get(this);
          if (info && !info.isAudio && Number(start) <= 0.5) {
            invalidateMediaSource(info.mediaSource, "sourcebuffer-remove");
          }
        } catch {
          // explicit playback pass-through
        }
        return originalRemove.call(this, start, end, ...rest);
      };
    }

    if (typeof SourceBuffer.prototype.appendBuffer === "function") {
      const originalAppendBuffer = SourceBuffer.prototype.appendBuffer;
      SourceBuffer.prototype.appendBuffer = function fluxnetAppendBuffer(data) {
        try {
          const info = sourceBufferInfo.get(this);
          if (info) {
            const msState = mediaSourceState.get(info.mediaSource);
            if (info.isAudio) {
              if (msState) {
                msState.hasAudioBuffer = true;
                msState.audioActiveInGeneration = true;
                recheckFallbackMappingsOnAudioActive(msState);
              }
            } else if (msState && msState.blobUrls.size && data) {
              const seq = ++appendBufferSeq;
              const bytes = data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : ArrayBuffer.isView(data)
                  ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                  : null;
              const lookup = lookupUrlForBytes(bytes);
              const primaryBlob = [...msState.blobUrls][msState.blobUrls.size - 1];
              diagLog("appendBuffer", {
                seq,
                msId: info.msId,
                generation: msState.generation,
                sbId: info.sbId,
                mimeType: info.mimeType,
                blobHash: safeShortHash(primaryBlob),
                byteLength: bytes?.byteLength || 0,
                boxes: lookup.keys.map((k) => k.split(":", 1)[0]),
                fingerprints: lookup.keys.slice(0, 4),
                matchSource: lookup.matchSource,
                matchedUrl: lookup.url ? safeUrlTag(lookup.url) : null,
              });
              if (lookup.matchSource === "multi-url-conflict" || lookup.matchSource === "ambiguous-poisoned") {
                invalidateMediaSource(info.mediaSource, lookup.matchSource, true);
              } else if (lookup.url && !msState.ambiguous) {
                for (const blobUrl of msState.blobUrls) {
                  emitMapping(msState, blobUrl, lookup.url, bytes);
                }
              }
            }
          }
        } catch {
          // never interfere with MSE appendBuffer
        }
        return originalAppendBuffer.call(this, data);
      };
    }
  }

  if (typeof Response !== "undefined" && typeof Response.prototype?.arrayBuffer === "function") {
    const originalArrayBuffer = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = function fluxnetResponseArrayBuffer() {
      let url = "";
      try { url = responseToUrl.get(this) || this.url || ""; } catch { /* ignore */ }
      const promise = originalArrayBuffer.call(this);
      try {
        if (isInstagramCdnVideoUrl(url)) {
          void promise.then((buf) => {
            if (buf instanceof ArrayBuffer) {
              const bytes = new Uint8Array(buf);
              if (inspectMp4InitTracks(bytes) !== "audio-only") {
                arrayBufferToUrl.set(buf, url);
              }
              indexBufferBytes(bytes, url, "response-arrayBuffer");
            }
          }).catch(() => {});
        }
      } catch {
        // explicit pass-through
      }
      return promise;
    };
  }

  if (typeof globalThis.fetch === "function") {
    const originalFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = function fluxnetFetch(input, init) {
      let requestUrl = "";
      try {
        requestUrl = typeof input === "string"
          ? input
          : (input && typeof input.url === "string" ? input.url : "");
      } catch {
        // ignore
      }
      const promise = originalFetch(input, init);
      try {
        if (isInstagramCdnVideoUrl(requestUrl)) {
          void promise.then((response) => {
            if (!response || !response.ok) return;
            const resolvedUrl = response.url || requestUrl;
            if (!isInstagramCdnVideoUrl(resolvedUrl)) return;
            const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
            if (contentType.startsWith("audio/")) return;
            responseToUrl.set(response, resolvedUrl);
            if (typeof response.clone === "function") {
              inspectClonedResponse(response.clone(), resolvedUrl);
            }
          }).catch(() => {});
        } else if (isInstagramApiJsonUrl(requestUrl)) {
          diagState.pipeline.apiRequestsSeen += 1;
          void promise.then((response) => {
            if (!response || !response.ok || typeof response.clone !== "function") return;
            const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
            if (contentType && !contentType.includes("json") && !contentType.includes("javascript") && !contentType.includes("text/plain")) {
              return;
            }
            const declaredLen = Number(response.headers?.get?.("content-length"));
            if (Number.isFinite(declaredLen) && declaredLen > MAX_JSON_SCAN_BYTES) return;
            inspectClonedJsonResponse(response.clone());
          }).catch(() => {});
        } else {
          try {
            const p = new URL(requestUrl, location.href);
            const h = p.hostname.toLowerCase().replace(/^www\./, "");
            const cleanPath = p.pathname.slice(0, 80);
            if ((h === "instagram.com" || h.endsWith(".instagram.com")) && diagState.pipeline.otherInstagramJsonRequests.length < 15) {
              if (!diagState.pipeline.otherInstagramJsonRequests.includes(cleanPath)) {
                diagState.pipeline.otherInstagramJsonRequests.push(cleanPath);
              }
            }
            if (h === "instagram.com" || h.endsWith(".instagram.com")) {
              void promise.then((response) => {
                if (!response || !response.ok || typeof response.clone !== "function") return;
                const ct = String(response.headers?.get?.("content-type") || "").toLowerCase();
                if (!ct.includes("json") && !ct.includes("javascript") && !ct.includes("text/plain")) return;
                void response.clone().text().then((txt) => {
                  const hasVV = txt.includes("video_versions");
                  const hasDash = txt.includes("video_dash_manifest") || txt.includes("dash_manifest");
                  if ((hasVV || hasDash) && diagState.pipeline.sameOriginResponsesSummary.length < 15) {
                    diagState.pipeline.sameOriginResponsesSummary.push({
                      via: "fetch-other",
                      path: cleanPath,
                      len: txt.length,
                      hasVV,
                      hasDash,
                    });
                    runShadowUnboundedJsonAudit((() => {
                      const t = txt.trimStart();
                      return JSON.parse(t.startsWith("for (;;);") ? t.slice(9) : t);
                    })(), `other:${cleanPath}`);
                    emitPipelineReport(`other-fetch:${cleanPath}`);
                  }
                }).catch(() => {});
              }).catch(() => {});
            }
          } catch { /* ignore */ }
        }
      } catch {
        // never interfere with page fetch
      }
      return promise;
    };
  }

  if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
    const xhrUrls = new WeakMap();
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function fluxnetXhrOpen(method, url, ...rest) {
      try {
        xhrUrls.set(this, typeof url === "string" ? url : String(url || ""));
      } catch {
        // ignore
      }
      return originalOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function fluxnetXhrSend(...args) {
      try {
        const url = xhrUrls.get(this) || "";
        if (isInstagramCdnVideoUrl(url)) {
          this.addEventListener("load", () => {
            try {
              const resolvedUrl = this.responseURL || url;
              if (!isInstagramCdnVideoUrl(resolvedUrl)) return;
              const contentType = String(this.getResponseHeader?.("content-type") || "").toLowerCase();
              if (contentType.startsWith("audio/")) return;
              if (this.response instanceof ArrayBuffer) {
                const bytes = new Uint8Array(this.response);
                if (inspectMp4InitTracks(bytes) !== "audio-only") {
                  arrayBufferToUrl.set(this.response, resolvedUrl);
                }
                indexBufferBytes(bytes, resolvedUrl, "xhr-arrayBuffer");
              }
            } catch {
              // ignore
            }
          });
        } else if (isInstagramApiJsonUrl(url)) {
          diagState.pipeline.apiRequestsSeen += 1;
          this.addEventListener("load", () => {
            try {
              diagState.pipeline.apiResponsesInspected += 1;
              if (this.responseType === "json" && this.response && typeof this.response === "object") {
                if (walkJsonForVideoVersions(this.response) > 0) {
                  upgradePendingVideoOnlyMappings();
                }
              } else if (!this.responseType || this.responseType === "text") {
                if (typeof this.responseText === "string") {
                  inspectJsonPayloadText(this.responseText, "api");
                }
              }
            } catch {
              // ignore
            }
          });
        } else {
          try {
            const p = new URL(url, location.href);
            const h = p.hostname.toLowerCase().replace(/^www\./, "");
            const cleanPath = p.pathname.slice(0, 80);
            if ((h === "instagram.com" || h.endsWith(".instagram.com")) && diagState.pipeline.otherInstagramJsonRequests.length < 15) {
              if (!diagState.pipeline.otherInstagramJsonRequests.includes(cleanPath)) {
                diagState.pipeline.otherInstagramJsonRequests.push(cleanPath);
              }
            }
            if (h === "instagram.com" || h.endsWith(".instagram.com")) {
              this.addEventListener("load", () => {
                try {
                  if (this.responseType && this.responseType !== "text") return;
                  const txt = typeof this.responseText === "string" ? this.responseText : "";
                  if (!txt || txt.length > MAX_JSON_SCAN_BYTES) return;
                  const hasVV = txt.includes("video_versions");
                  const hasDash = txt.includes("video_dash_manifest") || txt.includes("dash_manifest");
                  if ((hasVV || hasDash) && diagState.pipeline.sameOriginResponsesSummary.length < 15) {
                    diagState.pipeline.sameOriginResponsesSummary.push({
                      via: "xhr-other",
                      path: cleanPath,
                      len: txt.length,
                      hasVV,
                      hasDash,
                    });
                    const t = txt.trimStart();
                    const parsed = JSON.parse(t.startsWith("for (;;);") ? t.slice(9) : t);
                    runShadowUnboundedJsonAudit(parsed, `xhr-other:${cleanPath}`);
                    emitPipelineReport(`other-xhr:${cleanPath}`);
                  }
                } catch { /* ignore */ }
              });
            }
          } catch { /* ignore */ }
        }
      } catch {
        // ignore
      }
      return originalSend.apply(this, args);
    };
  }

  try {
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("DOMContentLoaded", () => {
        initialScriptsScanned = true;
        scanJsonScriptElements();
        emitPipelineReport("DOMContentLoaded");
      }, { once: true });

      document.addEventListener("fluxnet:mse-sync-request", () => {
        try {
          initialScriptsScanned = true;
          scanJsonScriptElements();
          upgradePendingVideoOnlyMappings();
          emitPipelineReport("mse-sync-request");
          document.dispatchEvent(new CustomEvent("fluxnet:mse-bridge-ready", {
            detail: { build: BRIDGE_BUILD_ID, supersededPreviousBridge },
          }));
          for (const record of blobUrlToMapping.values()) {
            document.dispatchEvent(new CustomEvent("fluxnet:mse-video-source", {
              detail: { ...record },
            }));
          }
        } catch {
          // ignore
        }
      });
    }
  } catch {
    // ignore
  }

  try {
    if (typeof MutationObserver === "function" && typeof document !== "undefined" && document.documentElement) {
      const scriptObserver = new MutationObserver((mutations) => {
        try {
          for (const mutation of mutations) {
            if (!mutation.addedNodes) continue;
            for (const node of mutation.addedNodes) {
              if (!node || node.nodeType !== 1) continue;
              if (node.tagName === "SCRIPT" && node.getAttribute?.("type") === "application/json") {
                if (!scannedScriptElements.has(node)) {
                  scannedScriptElements.add(node);
                  const text = node.textContent || "";
                  if (text.includes("video_versions")) inspectJsonPayloadText(text);
                }
              } else if (typeof node.querySelectorAll === "function") {
                scanJsonScriptElements(node);
              }
            }
          }
        } catch {
          // ignore
        }
      });
      scriptObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
  } catch {
    // ignore
  }

  try {
    document.dispatchEvent(new CustomEvent("fluxnet:mse-bridge-ready", {
      detail: { build: BRIDGE_BUILD_ID, supersededPreviousBridge },
    }));
  } catch {
    // ignore
  }
})();
