const MAX_WEBSITE_URL_LENGTH = 8192;

export function validateWebsitePageUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "Enter a public HTTP or HTTPS video page URL." };
  }
  if (trimmed.length > MAX_WEBSITE_URL_LENGTH) {
    return { ok: false, error: "Download URL is too long." };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Enter a public HTTP or HTTPS video page URL." };
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return { ok: false, error: "Enter a public HTTP or HTTPS video page URL." };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Embedded URL credentials are not allowed. FluxNet only probes public video pages.",
    };
  }
  const host = parsed.hostname.replace(/\.$/, "").toLowerCase();
  if (
    host === "localhost"
    || host.endsWith(".localhost")
    || host.endsWith(".local")
    || host.endsWith(".internal")
    || host === "127.0.0.1"
    || host === "0.0.0.0"
    || host === "::1"
    || host === "[::1]"
  ) {
    return { ok: false, error: "Enter a public HTTP or HTTPS video page URL." };
  }
  return { ok: true, url: parsed.toString() };
}

export function isMuxedWebsiteFormat(format) {
  if (!format || typeof format !== "object") return false;
  const container = typeof format.container === "string" ? format.container.toLowerCase() : "";
  return (
    (container === "mp4" || container === "webm")
    && format.videoCodec !== "none"
    && format.audioCodec !== "none"
    && !format.requiresSeparateAudio
  );
}

export function buildWebsiteFormatSelection(selectionKey) {
  if (!selectionKey || selectionKey === "bestAvailable") {
    return "bestAvailable";
  }
  const normalized = String(selectionKey).trim().toLowerCase();
  if (normalized === "mp3" || normalized === "audiomp3") {
    return "audioMp3";
  }
  if (/^(?:144|240|360|480|720|1080|1440|2160)$/.test(normalized)) {
    return { targetHeight: Number(normalized) };
  }
  return { exact: String(selectionKey) };
}

export function resolveWebsiteContainerExtension(catalog, selectionKey) {
  const normalized = typeof selectionKey === "string" ? selectionKey.trim().toLowerCase() : "";
  if (normalized === "mp3" || normalized === "audiomp3") {
    return "mp3";
  }
  if (/^(?:144|240|360|480|720|1080|1440|2160)$/.test(normalized)) {
    return "mp4";
  }
  if (!catalog || !Array.isArray(catalog.formats)) return null;
  if (!selectionKey || selectionKey === "bestAvailable") {
    if (!catalog.bestAvailable) return null;
    for (const ext of ["mp4", "webm"]) {
      const hasMatch = catalog.formats.some(
        (format) =>
          isMuxedWebsiteFormat(format)
          && typeof format.container === "string"
          && format.container.toLowerCase() === ext,
      );
      if (hasMatch) return ext;
    }
    return null;
  }
  const exact = catalog.formats.find((format) => format.formatId === selectionKey);
  if (!exact || !isMuxedWebsiteFormat(exact) || typeof exact.container !== "string") {
    return null;
  }
  const ext = exact.container.toLowerCase();
  return ext === "mp4" || ext === "webm" ? ext : null;
}

export function resolveWebsiteEstimatedFileSize(catalog, selectionKey) {
  if (!catalog || !Array.isArray(catalog.formats) || catalog.formats.length === 0) {
    return null;
  }
  const formats = catalog.formats.filter((f) => f && typeof f === "object");
  const validSize = (f) =>
    typeof f?.fileSize === "number" && Number.isFinite(f.fileSize) && f.fileSize > 0
      ? f.fileSize
      : null;

  const audioOnly = formats.filter(
    (f) => f.hasAudio && !f.hasVideo && f.audioCodec !== "none",
  );
  const bestAudioSize = (() => {
    const m4a = audioOnly
      .filter((f) => typeof f.container === "string" && f.container.toLowerCase() === "m4a")
      .map(validSize)
      .filter((s) => s !== null);
    if (m4a.length > 0) return Math.max(...m4a);
    const anyAudio = audioOnly.map(validSize).filter((s) => s !== null);
    return anyAudio.length > 0 ? Math.max(...anyAudio) : null;
  })();

  const normalized = typeof selectionKey === "string" ? selectionKey.trim().toLowerCase() : "";
  if (normalized === "mp3" || normalized === "audiomp3") {
    return bestAudioSize ?? validSize(formats[0]);
  }

  if (/^(?:144|240|360|480|720|1080|1440|2160)$/.test(normalized)) {
    const targetHeight = Number(normalized);
    // Prefer exact or closest <= target height video-only + best audio, or muxed at target height.
    const muxedExact = formats.find(
      (f) => isMuxedWebsiteFormat(f) && f.height === targetHeight && validSize(f) !== null,
    );
    const videoOnlyCandidates = formats
      .filter((f) => f.hasVideo && !f.hasAudio && typeof f.height === "number" && f.height > 0)
      .sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
    const exactVideo =
      videoOnlyCandidates.find((f) => f.height === targetHeight && typeof f.container === "string" && f.container.toLowerCase() === "mp4")
      ?? videoOnlyCandidates.find((f) => f.height === targetHeight)
      ?? videoOnlyCandidates.find((f) => (f.height ?? 0) <= targetHeight);

    if (exactVideo && validSize(exactVideo) !== null) {
      return validSize(exactVideo) + (bestAudioSize ?? 0);
    }
    if (muxedExact) {
      return validSize(muxedExact);
    }
    const highestVideo = videoOnlyCandidates.find((f) => validSize(f) !== null);
    if (highestVideo) {
      return validSize(highestVideo) + (bestAudioSize ?? 0);
    }
  }

  if (selectionKey && selectionKey !== "bestAvailable") {
    const exact = formats.find((f) => f.formatId === selectionKey);
    if (exact && validSize(exact) !== null) {
      return exact.hasVideo && !exact.hasAudio
        ? validSize(exact) + (bestAudioSize ?? 0)
        : validSize(exact);
    }
  }

  // bestAvailable: prefer highest-height split (video + audio) or highest muxed
  const bestVideoOnly = formats
    .filter((f) => f.hasVideo && !f.hasAudio && validSize(f) !== null)
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0))[0];
  const bestMuxed = formats
    .filter((f) => isMuxedWebsiteFormat(f) && validSize(f) !== null)
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0))[0];
  if (bestVideoOnly && (bestVideoOnly.height ?? 0) >= (bestMuxed?.height ?? 0)) {
    return validSize(bestVideoOnly) + (bestAudioSize ?? 0);
  }
  return validSize(bestMuxed) ?? validSize(formats[0]);
}

export function validateWebsiteDestinationPath(destination, expectedExtension) {
  const raw = typeof destination === "string" ? destination : "";
  const trimmed = raw.trim();
  const ext = typeof expectedExtension === "string" ? expectedExtension.toLowerCase() : "";
  if (!trimmed || (ext !== "mp4" && ext !== "webm" && ext !== "mp3")) {
    return {
      ok: false,
      error: "Choose a valid .mp4, .webm, or .mp3 destination file.",
    };
  }
  if (/[. ]$/.test(raw)) {
    return {
      ok: false,
      error: `The destination filename must end in .${ext} to match the selected ${ext.toUpperCase()} format.`,
    };
  }
  const normalized = raw.toLowerCase();
  if (!normalized.endsWith(`.${ext}`)) {
    return {
      ok: false,
      error: `The destination file extension must be .${ext} to match the selected ${ext.toUpperCase()} format. FluxNet never renames WebM to MP4 or vice versa.`,
    };
  }
  return { ok: true, destination: raw };
}

export function formatDiscoveredFormatDetails(format, formatBytesFn) {
  const container = typeof format?.container === "string" && format.container
    ? format.container.toUpperCase()
    : "MP4";
  const resolution = format?.height && format?.resolution
    ? `${format.height}p (${format.resolution})`
    : format?.height
      ? `${format.height}p`
      : format?.resolution || "Resolution unknown";
  const fps = typeof format?.fps === "number" && Number.isFinite(format.fps) && format.fps > 0
    ? `${Number.isInteger(format.fps) ? format.fps : format.fps.toFixed(1)} fps`
    : "FPS unavailable";
  const size = typeof format?.fileSize === "number" && Number.isFinite(format.fileSize)
    ? formatBytesFn(format.fileSize)
    : "Size unknown";
  return {
    container,
    resolution,
    fps,
    size,
    label: `${resolution} · ${container} · ${fps} · ${size} (ID: ${format?.formatId ?? "unknown"})`,
  };
}

export function formatWebsiteMediaBadge(websiteMedia) {
  if (!websiteMedia || typeof websiteMedia !== "object") return null;
  const container = typeof websiteMedia.container === "string"
    ? websiteMedia.container.toUpperCase()
    : "VIDEO";
  const height = typeof websiteMedia.height === "number" && websiteMedia.height > 0
    ? ` · ${websiteMedia.height}p`
    : "";
  const rawFormatId = typeof websiteMedia.formatId === "string" ? websiteMedia.formatId : "";
  const formatLabel = rawFormatId.startsWith("best[")
    ? `Best Available (${rawFormatId})`
    : rawFormatId
      ? `Format ${rawFormatId}`
      : "Muxed format";
  return `Website video · ${container}${height} · ${formatLabel}`;
}

export function canRetryDownloadDirectly(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.status !== "failed" && entry.status !== "cancelled") return false;
  return !entry.websiteMedia;
}

const LOGIN_GATING_ERROR_RE =
  /sign in|log\s*in|cookies|private video|age[- ]?restricted|members[- ]?only|authentication|confirm you['’]?re not a bot|login[- ]?gated|403\b/i;

const FORMAT_UNAVAILABLE_ERROR_RE =
  /requested format is not available|no video formats found|no muxed mp4 or webm format|no downloadable video format|format is not available/i;

export function formatWebsiteDiscoveryError(rawError, browserLoginEnabled, cookiePresence = null) {
  const detail = typeof rawError === "string" && rawError.trim()
    ? rawError.trim()
    : "media unavailable";
  if (FORMAT_UNAVAILABLE_ERROR_RE.test(detail)) {
    return `No compatible downloadable format was returned for this video (${detail}). Try another quality option or retry in a moment.`;
  }
  if (LOGIN_GATING_ERROR_RE.test(detail)) {
    const loginHint = browserLoginEnabled
      ? (cookiePresence
          ? `Browser login is ON (cookies: ${cookiePresence}). Make sure you are signed in to this site in Chrome and click Download again.`
          : "Make sure you are signed in to this site in Chrome and click Download again.")
      : "If this video requires login, turn ON Settings → Downloads → \"Use browser login for downloads\" and retry.";
    return `FluxNet could not extract a downloadable video from this page (${detail}). ${loginHint}`;
  }
  return `FluxNet could not retrieve downloadable video details from this page (${detail}).`;
}
