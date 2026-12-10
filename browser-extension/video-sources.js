const STANDARD_QUALITY_TIERS = [1080, 720, 360, 240, 144];

function buildQualityChoices(maxHeight) {
  const height = Number.isInteger(maxHeight) && maxHeight > 0 ? maxHeight : null;
  const tiers = height
    ? STANDARD_QUALITY_TIERS.filter((tier) => tier <= height)
    : STANDARD_QUALITY_TIERS;
  const choices = tiers.length
    ? tiers.map((tier) => ({ value: `website-video:${tier}`, label: `Video — ${tier}p`, quality: String(tier) }))
    : [{ value: `website-video:${height}`, label: `Video — ${height}p`, quality: String(height) }];
  choices.push({ value: "website-video:mp3", label: "Audio — MP3", quality: "mp3" });
  return choices;
}

function videoSourceLabel(source, index, sourceCount) {
  if (source?.mediaType === "website-video") {
    if (Number.isInteger(source.height) && source.height > 0) {
      return `${source.height}p · Video`;
    }
    return "Detected video";
  }
  if (source?.mediaType === "video-only" || source?.videoOnly === true) {
    if (Number.isInteger(source.height) && source.height > 0) {
      const dimensions = Number.isInteger(source.width) && source.width > 0
        ? ` (${source.width} × ${source.height})`
        : "";
      return `${source.height}p${dimensions} · Video only (no audio)`;
    }
    return "Detected stream · Video only (no audio)";
  }
  if (Number.isInteger(source.height) && source.height > 0) {
    const dimensions = Number.isInteger(source.width) && source.width > 0
      ? ` (${source.width} × ${source.height})`
      : "";
    const label = `${source.height}p${dimensions}`;
    return sourceCount > 1 ? `${label} · source ${index + 1}` : label;
  }
  const name = sourceCount > 1 ? `Source ${index + 1}` : "Original source";
  return `${name} · ${String(source.mediaType || "video").toUpperCase()} · resolution unavailable`;
}

function canDownloadVideoSource(source, downloadStarted = false) {
  return !downloadStarted && source?.registered === true;
}

function selectVideoOverlayPlayer(players, resourceUrl) {
  const usable = players.filter((player) => player.visible
    && Number.isFinite(player.width) && player.width > 0
    && Number.isFinite(player.height) && player.height > 0);
  const exact = usable.filter((player) => player.urls.includes(resourceUrl));
  if (exact.length === 1) return exact[0].video;
  if (exact.length > 1) {
    const playingExact = exact.filter((player) => player.playing);
    return playingExact.length === 1 ? playingExact[0].video : null;
  }
  // For MSE/blob players with no direct CDN URL match, never hijack a player
  // that is already bound to a different confirmed video URL.
  const unboundPlaying = usable.filter((player) => player.playing
    && (!player.boundUrl || player.boundUrl === resourceUrl));
  return unboundPlaying.length === 1 ? unboundPlaying[0].video : null;
}

(() => {
  function parseInstagramCdnUrl(rawUrl) {
    let url;
    try {
      url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    const isInstagramCdn = host === "cdninstagram.com" || host.endsWith(".cdninstagram.com")
      || host === "fbcdn.net" || host.endsWith(".fbcdn.net");
    return isInstagramCdn ? url : null;
  }

  function decodeInstagramEfgObject(url) {
    const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
    const candidates = [];
    for (const segment of rawQuery.split("&")) {
      if (!segment) continue;
      const eqIndex = segment.indexOf("=");
      const rawKey = eqIndex >= 0 ? segment.slice(0, eqIndex) : segment;
      const rawVal = eqIndex >= 0 ? segment.slice(eqIndex + 1) : "";
      let key = rawKey;
      try { key = decodeURIComponent(rawKey); } catch { /* keep rawKey */ }
      if (key.toLowerCase() === "efg") {
        try { candidates.push(decodeURIComponent(rawVal)); } catch { /* ignore */ }
        candidates.push(rawVal);
        break;
      }
    }
    for (const [key, value] of url.searchParams.entries()) {
      if (key.toLowerCase() === "efg" && value) {
        candidates.push(value);
        break;
      }
    }
    for (const candidate of candidates) {
      try {
        const normalized = candidate.trim().replace(/ /g, "+").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
        if (!normalized || normalized.length % 4 === 1) continue;
        const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
        const binary = atob(padded);
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
        const parsed = JSON.parse(new TextDecoder().decode(bytes));
        if (parsed && typeof parsed === "object") return parsed;
      } catch {
        // try next candidate
      }
    }
    return null;
  }

  function isInstagramAudioOnlyMediaUrl(rawUrl) {
    const url = parseInstagramCdnUrl(rawUrl);
    if (!url) return false;
    const pathname = url.pathname.toLowerCase();
    const isM78AudioPath = pathname.includes("/m78/");
    const efg = decodeInstagramEfgObject(url);
    const vencodeTag = typeof efg?.vencode_tag === "string" ? efg.vencode_tag.toLowerCase() : "";
    if (vencodeTag) {
      const hasVideoCodecOrRes = /(?:vp0?[89]|avc1|avc3|h264|hev1|hvc1|hevc|av01|progressive|(?:\b|_)(?:144|240|360|480|540|720|1080|1440|2160)p(?:\b|_)|_q[1-9]0\b)/i.test(vencodeTag);
      const hasAudioMarker = vencodeTag === "audio"
        || /(?:[._-]audio|audio[._-]|audio_?only|heaac|aac|opus|mp4a|vorbis)/i.test(vencodeTag);
      if (hasAudioMarker && !hasVideoCodecOrRes) return true;
      if (hasVideoCodecOrRes && !hasAudioMarker && !isM78AudioPath) return false;
    }
    return isM78AudioPath;
  }

  function isInstagramVideoOnlyMediaUrl(rawUrl) {
    const url = parseInstagramCdnUrl(rawUrl);
    if (!url) return false;
    const efg = decodeInstagramEfgObject(url);
    if (efg?.is_video_only === true) return true;
    const vencodeTag = typeof efg?.vencode_tag === "string" ? efg.vencode_tag.toLowerCase() : "";
    return Boolean(vencodeTag && /(?:video_?only|no_?audio|mute)/i.test(vencodeTag));
  }

  function extractInstagramAssetId(rawUrl) {
    const url = parseInstagramCdnUrl(rawUrl);
    if (!url) return "";
    const efg = decodeInstagramEfgObject(url);
    return efg?.xpv_asset_id !== undefined && efg?.xpv_asset_id !== null && String(efg.xpv_asset_id).trim() !== ""
      ? String(efg.xpv_asset_id).trim()
      : "";
  }

  globalThis.FluxNetVideoSources = Object.freeze({
    videoSourceLabel,
    canDownloadVideoSource,
    buildQualityChoices,
  });
  globalThis.FluxNetVideoMedia = Object.freeze({
    selectVideoOverlayPlayer,
    isInstagramAudioOnlyMediaUrl,
    isInstagramVideoOnlyMediaUrl,
    extractInstagramAssetId,
  });
})();
