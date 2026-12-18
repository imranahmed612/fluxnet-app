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

export const STANDARD_VIDEO_RUNGS = [1080, 720, 480, 360, 240, 144];

function parseTargetHeightKey(normalized) {
  if (!/^\d{3,4}$/.test(normalized)) return null;
  const num = Number(normalized);
  return Number.isInteger(num) && num >= 144 && num <= 2160 ? num : null;
}

export const AUDIO_QUALITY_OPTIONS = [
  { key: "mp3", label: "MP3", hint: "Plays everywhere", extension: "mp3", losslessNote: false },
  { key: "mp3-320", label: "MP3 320 kbps", hint: "Highest MP3 quality", extension: "mp3", losslessNote: true },
  { key: "audio-original", label: "Original audio", hint: "Exact source quality, small file", extension: "m4a", losslessNote: false },
  { key: "flac", label: "FLAC", hint: "Lossless", extension: "flac", losslessNote: true },
  { key: "wav", label: "WAV", hint: "For editing", extension: "wav", losslessNote: true },
];

export const AUDIO_SOURCE_HONEST_NOTE =
  "Source audio is already compressed; FLAC, WAV, and 320 kbps preserve it without further loss and cannot add detail beyond the source.";

export function buildWebsiteFormatSelection(selectionKey) {
  if (!selectionKey || selectionKey === "bestAvailable") {
    return "bestAvailable";
  }
  const normalized = String(selectionKey).trim().toLowerCase();
  if (normalized === "mp3" || normalized === "audiomp3") {
    return "audioMp3";
  }
  if (normalized === "mp3-320" || normalized === "audiomp3high") {
    return "audioMp3High";
  }
  if (normalized === "audio-original" || normalized === "audiooriginal") {
    return "audioOriginal";
  }
  if (normalized === "flac" || normalized === "audioflac") {
    return "audioFlac";
  }
  if (normalized === "wav" || normalized === "audiowav") {
    return "audioWav";
  }
  const parsedHeight = parseTargetHeightKey(normalized);
  if (parsedHeight !== null) {
    return { targetHeight: parsedHeight };
  }
  return { exact: String(selectionKey) };
}

export function resolveWebsiteContainerExtension(catalog, selectionKey) {
  const normalized = typeof selectionKey === "string" ? selectionKey.trim().toLowerCase() : "";
  if (normalized === "mp3" || normalized === "audiomp3" || normalized === "mp3-320" || normalized === "audiomp3high") {
    return "mp3";
  }
  if (normalized === "flac" || normalized === "audioflac") {
    return "flac";
  }
  if (normalized === "wav" || normalized === "audiowav") {
    return "wav";
  }
  if (normalized === "audio-original" || normalized === "audiooriginal") {
    const formats = Array.isArray(catalog?.formats) ? catalog.formats : [];
    const bestAudio = formats
      .filter((f) => f && f.hasAudio && !f.hasVideo && f.audioCodec !== "none")
      .sort((a, b) => (b.fileSize ?? 0) - (a.fileSize ?? 0))[0];
    const ext = typeof bestAudio?.container === "string" ? bestAudio.container.toLowerCase() : "";
    if (ext === "opus" || ext === "webm" || ext === "m4a") return ext;
    return "m4a";
  }
  if (parseTargetHeightKey(normalized) !== null) {
    return "mp4";
  }
  if (!catalog || !Array.isArray(catalog.formats)) return null;
  if (!selectionKey || selectionKey === "bestAvailable") {
    if (!catalog.bestAvailable) {
      return catalog.formats.some((format) => format && format.hasVideo) ? "mp4" : null;
    }
    for (const ext of ["mp4", "webm"]) {
      const hasMatch = catalog.formats.some(
        (format) =>
          isMuxedWebsiteFormat(format)
          && typeof format.container === "string"
          && format.container.toLowerCase() === ext,
      );
      if (hasMatch) return ext;
    }
    return catalog.formats.some((format) => format && format.hasVideo) ? "mp4" : null;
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
  const duration = typeof catalog.durationSeconds === "number"
    && Number.isFinite(catalog.durationSeconds)
    && catalog.durationSeconds > 0
    ? catalog.durationSeconds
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
    return bestAudioSize ?? (duration ? Math.round((duration * 192_000) / 8) : validSize(formats[0]));
  }
  if (normalized === "mp3-320" || normalized === "audiomp3high") {
    return duration ? Math.round((duration * 320_000) / 8) : (bestAudioSize ? Math.round(bestAudioSize * 2.2) : null);
  }
  if (normalized === "audio-original" || normalized === "audiooriginal") {
    return bestAudioSize ?? validSize(formats[0]);
  }
  if (normalized === "flac" || normalized === "audioflac") {
    return duration ? Math.round((duration * 750_000) / 8) : (bestAudioSize ? Math.round(bestAudioSize * 5) : null);
  }
  if (normalized === "wav" || normalized === "audiowav") {
    // 16-bit 44.1 kHz stereo PCM = 1,411.2 kbps = 176,400 bytes/sec
    return duration ? Math.round(duration * 176_400) : (bestAudioSize ? Math.round(bestAudioSize * 10) : null);
  }

  const parsedTargetHeight = parseTargetHeightKey(normalized);
  if (parsedTargetHeight !== null) {
    const targetHeight = parsedTargetHeight;
    const nearFloor = Math.floor((targetHeight * 85) / 100);
    const muxedNear = formats.find(
      (f) => isMuxedWebsiteFormat(f) && typeof f.height === "number" && f.height >= nearFloor && f.height <= targetHeight && validSize(f) !== null,
    );
    const videoOnlyCandidates = formats
      .filter((f) => f.hasVideo && !f.hasAudio && typeof f.height === "number" && f.height > 0)
      .sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
    const exactVideo =
      videoOnlyCandidates.find((f) => f.height === targetHeight && typeof f.container === "string" && f.container.toLowerCase() === "mp4")
      ?? videoOnlyCandidates.find((f) => f.height === targetHeight)
      ?? videoOnlyCandidates.find((f) => (f.height ?? 0) >= nearFloor && (f.height ?? 0) <= targetHeight);

    if (exactVideo && validSize(exactVideo) !== null) {
      return validSize(exactVideo) + (bestAudioSize ?? 0);
    }
    if (muxedNear) {
      return validSize(muxedNear);
    }
    // Missing intermediate rung: estimate downscaled size from smallest higher source
    const higherVideo = [...videoOnlyCandidates]
      .filter((f) => (f.height ?? 0) > targetHeight && validSize(f) !== null)
      .sort((a, b) => (a.height ?? 0) - (b.height ?? 0))[0];
    if (higherVideo) {
      const ratio = Math.min(1, (targetHeight / (higherVideo.height ?? targetHeight)) ** 1.35);
      return Math.round(validSize(higherVideo) * ratio) + (bestAudioSize ?? 0);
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

export function buildWebsiteQualityLadder(catalog) {
  const formats = Array.isArray(catalog?.formats) ? catalog.formats : [];
  const heights = formats
    .filter((f) => f && f.hasVideo && typeof f.height === "number" && f.height > 0)
    .map((f) => f.height);
  const sourceMaxHeight = heights.length > 0 ? Math.max(...heights) : null;

  const rungHeights = [...STANDARD_VIDEO_RUNGS];
  if (
    sourceMaxHeight !== null
    && sourceMaxHeight >= 144
    && sourceMaxHeight < 1080
    && !rungHeights.includes(sourceMaxHeight)
  ) {
    rungHeights.push(sourceMaxHeight);
    rungHeights.sort((a, b) => b - a);
  }

  const videoRungs = rungHeights.map((height) => {
    const isSourceRung = Boolean(
      sourceMaxHeight !== null
      && height === sourceMaxHeight
      && !STANDARD_VIDEO_RUNGS.includes(height),
    );
    const nearFloor = Math.floor((height * 85) / 100);
    const hasNative = isSourceRung || heights.some((h) => h >= nearFloor && h <= height);
    const hasHigher = heights.some((h) => h > height);
    const disabled = Boolean(sourceMaxHeight && height > sourceMaxHeight);
    const downscaled = !disabled && !hasNative && hasHigher;
    const estimatedBytes = disabled ? null : resolveWebsiteEstimatedFileSize(catalog, String(height));
    return {
      key: String(height),
      height,
      label: disabled
        ? `${height}p (Source is ${sourceMaxHeight}p)`
        : isSourceRung
          ? `${height}p (Source)`
          : `${height}p`,
      disabled,
      downscaled,
      isSourceRung,
      estimatedBytes,
    };
  });

  const audioChoices = AUDIO_QUALITY_OPTIONS.map((opt) => ({
    key: opt.key,
    label: opt.label,
    hint: opt.hint,
    extension: resolveWebsiteContainerExtension(catalog, opt.key) ?? opt.extension,
    losslessNote: opt.losslessNote,
    estimatedBytes: resolveWebsiteEstimatedFileSize(catalog, opt.key),
  }));

  return { sourceMaxHeight, videoRungs, audioChoices };
}

export function resolveDefaultWebsiteSelection(
  catalog,
  requestedKey = null,
  preferredQuality = null,
) {
  const ladder = buildWebsiteQualityLadder(catalog);
  const pickIfValid = (rawKey) => {
    const normalized = typeof rawKey === "string" ? rawKey.trim().toLowerCase() : "";
    if (!normalized || normalized === "bestavailable" || normalized === "always-ask") return null;
    const enabledVideo = ladder.videoRungs.find((r) => !r.disabled && r.key.toLowerCase() === normalized);
    if (enabledVideo) return enabledVideo.key;
    const audioMatch = ladder.audioChoices.find((a) => a.key.toLowerCase() === normalized);
    if (audioMatch) return audioMatch.key;
    return null;
  };
  const explicitMatch = pickIfValid(requestedKey);
  if (explicitMatch) return explicitMatch;
  const preferredMatch = pickIfValid(preferredQuality);
  if (preferredMatch) return preferredMatch;
  const highestEnabled = ladder.videoRungs.find((r) => !r.disabled);
  return highestEnabled ? highestEnabled.key : "1080";
}

export function resolveAutoSortSubfolder(filename, mimeType = null) {
  const lower = typeof filename === "string" ? filename.trim().toLowerCase() : "";
  const mime = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
  if (/\.(mp4|webm|mkv|mov|avi|m4v|flv|wmv)$/.test(lower) || mime.startsWith("video/")) {
    return "Videos";
  }
  if (/\.(mp3|m4a|opus|flac|wav|aac|ogg)$/.test(lower) || mime.startsWith("audio/")) {
    return "Music";
  }
  return null;
}

export function shouldShowAutoSortSuggestion({
  filename,
  mimeType = null,
  sortDownloadsIntoFolders = false,
  autoSortSuggestionShown = false,
}) {
  if (sortDownloadsIntoFolders || autoSortSuggestionShown) return false;
  return resolveAutoSortSubfolder(filename, mimeType) === "Music";
}

export function replaceMediaPathExtension(pathValue, nextExtension) {
  const raw = typeof pathValue === "string" ? pathValue : "";
  const ext = typeof nextExtension === "string" ? nextExtension.trim().replace(/^\./, "").toLowerCase() : "";
  if (!raw || !ext) return raw;
  const lastSlash = Math.max(raw.lastIndexOf("\\"), raw.lastIndexOf("/"));
  const dirPart = lastSlash >= 0 ? raw.slice(0, lastSlash + 1) : "";
  const filePart = lastSlash >= 0 ? raw.slice(lastSlash + 1) : raw;
  if (!filePart) return raw;
  const stripped = filePart.replace(/\.(mp4|webm|mp3|m4a|opus|flac|wav|mkv|mov|m4v)$/i, "");
  return `${dirPart}${stripped || filePart}.${ext}`;
}

const ALLOWED_WEBSITE_EXTENSIONS = new Set(["mp4", "webm", "mp3", "m4a", "opus", "flac", "wav"]);

export function validateWebsiteDestinationPath(destination, expectedExtension) {
  const raw = typeof destination === "string" ? destination : "";
  const trimmed = raw.trim();
  const ext = typeof expectedExtension === "string" ? expectedExtension.toLowerCase() : "";
  if (!trimmed || !ALLOWED_WEBSITE_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      error: "Choose a valid destination file with a matching media extension.",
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
      error: `The destination file extension must be .${ext} to match the selected ${ext.toUpperCase()} format.`,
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
