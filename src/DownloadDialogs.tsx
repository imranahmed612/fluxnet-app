import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { CustomSelect } from "./CustomSelect";
import {
  AUDIO_SOURCE_HONEST_NOTE,
  buildWebsiteQualityLadder,
  replaceMediaPathExtension,
  resolveAutoSortSubfolder,
  resolveDefaultWebsiteSelection,
  resolveWebsiteContainerExtension,
  shouldShowAutoSortSuggestion,
  type VideoDiscovery,
  type WebsiteMediaInfo,
} from "./websiteDownload.mjs";

type DuplicateDownloadMatch = {
  id: string;
  filename: string;
  destination: string;
};

export type DownloadSegmentInfo = {
  index: number;
  start: number;
  end: number;
  downloaded: number;
  completed: boolean;
};

export type DialogDownloadEntry = {
  id: string;
  url: string;
  destination: string;
  filename: string;
  status: "queued" | "downloading" | "paused" | "completed" | "failed" | "cancelled";
  totalBytes: number | null;
  downloadedBytes: number;
  speedBytesPerSecond: number;
  elapsedMs: number;
  remainingSeconds: number | null;
  error: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  attempts: number;
  websiteMedia?: WebsiteMediaInfo | null;
  segments?: DownloadSegmentInfo[];
  etag?: string | null;
  lastModified?: string | null;
};

export type DownloadCategory =
  | "Compressed"
  | "Video"
  | "Audio"
  | "Documents"
  | "Programs"
  | "General";

export const DOWNLOAD_CATEGORIES: DownloadCategory[] = [
  "Video",
  "Audio",
  "Documents",
  "Compressed",
  "Programs",
  "General",
];

export type PendingFileInfoRequest = {
  kind: "direct" | "website";
  url: string;
  filename: string;
  mimeType?: string | null;
  fileSizeBytes?: number | null;
  hlsPlaylist?: unknown;
  websiteCatalog?: VideoDiscovery | null;
  websiteFormatSelection?: string | null;
  cookieToken?: string | null;
  onQueued?: (entry: DialogDownloadEntry) => void;
  onDismissed?: () => void;
};

export function detectDownloadCategory(filename: string, mimeType?: string | null): DownloadCategory {
  const lowerName = (filename || "").toLowerCase();
  const ext = lowerName.includes(".") ? lowerName.split(".").pop() ?? "" : "";
  const mime = (mimeType || "").toLowerCase();

  if (["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "zst", "cab", "iso"].includes(ext)
    || mime.includes("zip") || mime.includes("compressed") || mime.includes("tar")) {
    return "Compressed";
  }
  if (["mp4", "webm", "mkv", "mov", "avi", "flv", "wmv", "m4v", "ts", "m3u8"].includes(ext)
    || mime.startsWith("video/")) {
    return "Video";
  }
  if (["mp3", "m4a", "flac", "wav", "ogg", "opus", "aac", "wma", "aiff"].includes(ext)
    || mime.startsWith("audio/")) {
    return "Audio";
  }
  if (["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "csv", "epub", "rtf"].includes(ext)
    || mime.includes("pdf") || mime.includes("document") || mime.startsWith("text/")) {
    return "Documents";
  }
  if (["exe", "msi", "msix", "dmg", "pkg", "deb", "rpm", "appimage", "apk", "bat", "ps1"].includes(ext)
    || mime.includes("x-msdownload") || mime.includes("executable")) {
    return "Programs";
  }
  return "General";
}

export function extractParentDirectory(filePath: string): string | null {
  const trimmed = filePath.trim();
  const sepIndex = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (sepIndex <= 0) return null;
  return trimmed.slice(0, sepIndex);
}

export function joinDirectoryAndFilename(dir: string | null | undefined, filename: string): string {
  if (!dir || !dir.trim()) return filename;
  return `${dir.trim().replace(/[\\/]+$/, "")}\\${filename}`;
}

export function isAbsoluteSavePath(filePath: string): boolean {
  const trimmed = (filePath || "").trim();
  return /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\") || trimmed.startsWith("/");
}

export function resolveCategorySavePath(
  filename: string,
  category: DownloadCategory,
  defaultDownloadDirectory: string | null | undefined,
  categoryDirectories: Record<string, string> | undefined,
  sortIntoFolders = false,
  mimeType: string | null = null,
): string {
  const remembered = categoryDirectories?.[category];
  if (remembered && remembered.trim()) {
    return joinDirectoryAndFilename(remembered, filename);
  }
  if (defaultDownloadDirectory && defaultDownloadDirectory.trim()) {
    if (sortIntoFolders) {
      const subfolder = resolveAutoSortSubfolder(filename, mimeType);
      if (subfolder) {
        return joinDirectoryAndFilename(
          joinDirectoryAndFilename(defaultDownloadDirectory, subfolder),
          filename,
        );
      }
    }
    return joinDirectoryAndFilename(defaultDownloadDirectory, filename);
  }
  return filename;
}

function formatBytesHuman(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "Unknown";
  }
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatTransferRate(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "0.00 KB/s";
  if (bytesPerSecond >= 1_000_000) return `${(bytesPerSecond / 1_000_000).toFixed(2)} MB/s`;
  return `${(bytesPerSecond / 1_000).toFixed(1)} KB/s`;
}

function formatTimeRemaining(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return "Unknown";
  }
  const rounded = Math.ceil(seconds);
  const hrs = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function DownloadFileInfoDialog({
  request,
  defaultDownloadDirectory,
  categoryDirectories,
  preferredQuality = null,
  sortDownloadsIntoFolders = false,
  autoSortSuggestionShown = false,
  onAutoSortSuggestionDecision,
  discovering = false,
  discoveryError = null,
  onRememberCategoryPath,
  onChangeWebsiteFormat,
  onStartDownload,
  onDownloadLater,
  onCancel,
}: {
  request: PendingFileInfoRequest;
  defaultDownloadDirectory: string | null;
  categoryDirectories: Record<string, string>;
  preferredQuality?: string | null;
  sortDownloadsIntoFolders?: boolean;
  autoSortSuggestionShown?: boolean;
  onAutoSortSuggestionDecision?: (enableAutoSort: boolean) => Promise<void> | void;
  discovering?: boolean;
  discoveryError?: string | null;
  onRememberCategoryPath: (category: DownloadCategory, directory: string) => Promise<void>;
  onChangeWebsiteFormat?: (selectionKey: string) => void;
  onStartDownload: (destination: string) => Promise<void>;
  onDownloadLater: (destination: string) => Promise<void>;
  onCancel: () => void;
}) {
  const initialCategory = detectDownloadCategory(request.filename, request.mimeType);
  const [category, setCategory] = useState<DownloadCategory>(initialCategory);
  const [fallbackDownloadDir, setFallbackDownloadDir] = useState<string | null>(null);
  const effectiveDefaultDir = defaultDownloadDirectory || fallbackDownloadDir;
  const [savePath, setSavePath] = useState<string>(() =>
    resolveCategorySavePath(
      request.filename,
      initialCategory,
      defaultDownloadDirectory,
      categoryDirectories,
      sortDownloadsIntoFolders,
      request.mimeType ?? null,
    ),
  );
  const [userEditedPath, setUserEditedPath] = useState(false);
  const [duplicateMatch, setDuplicateMatch] = useState<DuplicateDownloadMatch | null>(null);
  const [showAutoSortPrompt, setShowAutoSortPrompt] = useState(false);
  const [suggestionHandledLocally, setSuggestionHandledLocally] = useState(false);

  useEffect(() => {
    if (defaultDownloadDirectory && defaultDownloadDirectory.trim()) return;
    let active = true;
    void invoke<string | null>("get_system_download_directory")
      .then((dir) => {
        if (active && dir && dir.trim()) setFallbackDownloadDir(dir.trim());
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [defaultDownloadDirectory]);

  useEffect(() => {
    if (userEditedPath) return;
    const resolved = resolveCategorySavePath(
      request.filename,
      category,
      effectiveDefaultDir,
      categoryDirectories,
      sortDownloadsIntoFolders,
      request.mimeType ?? null,
    );
    setSavePath((prev) => {
      if (!isAbsoluteSavePath(prev) && isAbsoluteSavePath(resolved)) {
        return resolved;
      }
      if (prev !== resolved && isAbsoluteSavePath(resolved)) {
        return resolved;
      }
      return prev;
    });
  }, [
    request.filename,
    request.mimeType,
    category,
    effectiveDefaultDir,
    categoryDirectories,
    sortDownloadsIntoFolders,
    userEditedPath,
  ]);
  const [fileSize, setFileSize] = useState<number | null>(request.fileSizeBytes ?? null);
  const [description, setDescription] = useState<string>("");
  const [rememberPath, setRememberPath] = useState(false);
  const [submitting, setSubmitting] = useState<"start" | "later" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const effectiveWebsiteSelection = request.kind === "website" && request.websiteCatalog
    ? resolveDefaultWebsiteSelection(request.websiteCatalog, request.websiteFormatSelection, preferredQuality)
    : (request.websiteFormatSelection ?? "bestAvailable");

  const effectiveWebsiteExtension = request.kind === "website" && request.websiteCatalog
    ? (resolveWebsiteContainerExtension(request.websiteCatalog, effectiveWebsiteSelection) ?? "mp4")
    : null;

  useEffect(() => {
    if (!effectiveWebsiteExtension) return;
    setSavePath((prev) => {
      if (!prev.trim()) return prev;
      return replaceMediaPathExtension(prev, effectiveWebsiteExtension);
    });
    setError(null);
  }, [effectiveWebsiteExtension]);

  useEffect(() => {
    let active = true;
    const selectionKey = request.kind === "website"
      ? (request.websiteCatalog ? effectiveWebsiteSelection : (request.websiteFormatSelection ?? null))
      : null;
    void invoke<DuplicateDownloadMatch | null>("check_duplicate_download", {
      url: request.url,
      selectionKey,
      filename: request.filename,
    })
      .then((match) => {
        if (active) setDuplicateMatch(match ?? null);
      })
      .catch(() => {
        if (active) setDuplicateMatch(null);
      });
    return () => {
      active = false;
    };
  }, [request.kind, request.url, request.filename, request.websiteCatalog, request.websiteFormatSelection, effectiveWebsiteSelection]);

  useEffect(() => {
    if (request.kind === "website") {
      setFileSize(
        typeof request.fileSizeBytes === "number" && request.fileSizeBytes > 0
          ? request.fileSizeBytes
          : null,
      );
    } else if (typeof request.fileSizeBytes === "number" && request.fileSizeBytes > 0) {
      setFileSize(request.fileSizeBytes);
    }
  }, [request.kind, request.fileSizeBytes]);

  useEffect(() => {
    if (discoveryError) {
      setError(discoveryError);
      setSubmitting(null);
    }
  }, [discoveryError]);

  useEffect(() => {
    let active = true;
    if (request.kind === "direct" && request.fileSizeBytes == null) {
      void invoke<number | null>("probe_download_head_size", { url: request.url })
        .then((size) => {
          if (active && typeof size === "number" && size > 0) setFileSize(size);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [request.kind, request.url, request.fileSizeBytes]);

  const handleCategoryChange = (nextCategory: DownloadCategory) => {
    setCategory(nextCategory);
    const currentFile = savePath.split(/[\\/]/).pop() || request.filename;
    setSavePath(
      resolveCategorySavePath(
        currentFile,
        nextCategory,
        effectiveDefaultDir,
        categoryDirectories,
        sortDownloadsIntoFolders,
        request.mimeType ?? null,
      ),
    );
  };

  const handleBrowse = async () => {
    try {
      const picked = await save({
        title: "Save download as",
        defaultPath: savePath || request.filename,
      });
      if (typeof picked === "string" && picked.trim()) {
        setSavePath(picked);
        setUserEditedPath(true);
        setError(null);
      }
    } catch (browseError) {
      setError(browseError instanceof Error ? browseError.message : String(browseError));
    }
  };

  const runSubmitWithDestination = async (mode: "start" | "later", targetPath: string) => {
    setSubmitting(mode);
    setError(null);
    try {
      if (rememberPath) {
        const parentDir = extractParentDirectory(targetPath);
        if (parentDir) {
          await onRememberCategoryPath(category, parentDir);
        }
      }
      if (mode === "start") {
        await onStartDownload(targetPath);
      } else {
        await onDownloadLater(targetPath);
      }
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : String(submitError));
      setSubmitting(null);
    }
  };

  const handleSubmit = async (mode: "start" | "later") => {
    const trimmed = savePath.trim();
    if (!trimmed) {
      setError("Choose a Save As destination path before starting.");
      return;
    }
    if (
      mode === "start"
      && shouldShowAutoSortSuggestion({
        filename: trimmed,
        mimeType: request.mimeType ?? null,
        sortDownloadsIntoFolders,
        autoSortSuggestionShown: autoSortSuggestionShown || suggestionHandledLocally,
      })
    ) {
      setSuggestionHandledLocally(true);
      setShowAutoSortPrompt(true);
      // Persist shown flag immediately so even if ignored/closed it never nags again.
      void Promise.resolve(onAutoSortSuggestionDecision?.(false)).catch(() => {});
      return;
    }
    await runSubmitWithDestination(mode, trimmed);
  };

  const handleAutoSortChoice = async (enableAutoSort: boolean) => {
    setShowAutoSortPrompt(false);
    let finalDest = savePath.trim();
    if (enableAutoSort) {
      await Promise.resolve(onAutoSortSuggestionDecision?.(true)).catch(() => {});
      if (!userEditedPath) {
        const currentFile = finalDest.split(/[\\/]/).pop() || request.filename;
        finalDest = resolveCategorySavePath(
          currentFile,
          category,
          effectiveDefaultDir,
          categoryDirectories,
          true,
          request.mimeType ?? null,
        );
        setSavePath(finalDest);
      }
    }
    await runSubmitWithDestination("start", finalDest);
  };

  return (
    <div className="fn-dialog-backdrop" role="dialog" aria-modal="true" aria-labelledby="fn-fileinfo-title">
      <div className="panel fn-dialog-card fn-dialog-fileinfo" data-testid="dialog-file-info">
        <div className="fn-dialog-header">
          <div>
            <div className="eyebrow">NEW DOWNLOAD</div>
            <h2 id="fn-fileinfo-title">Download File Info</h2>
          </div>
          <div className="fn-dialog-size-pill" data-testid="fileinfo-size" title={fileSize ? `${fileSize.toLocaleString()} bytes` : (discovering ? "Checking file size…" : "File size unknown")}>
            <span>File size</span>
            <strong>{fileSize ? formatBytesHuman(fileSize) : (discovering ? "Checking…" : "Unknown")}</strong>
          </div>
        </div>

        <div className="fn-dialog-body fn-dialog-form">
          <div className="fn-form-row">
            <label htmlFor="fn-fi-url">URL</label>
            <input id="fn-fi-url" className="fn-input fn-mono-input" readOnly value={request.url} aria-label="Download URL" title={request.url} />
          </div>

          <div className="fn-form-row">
            <label htmlFor="fn-fi-cat">Category</label>
            <CustomSelect
              id="fn-fi-cat"
              value={category}
              ariaLabel="Download Category"
              options={DOWNLOAD_CATEGORIES.map((cat) => ({ value: cat, label: cat }))}
              onChange={(val) => handleCategoryChange(val as DownloadCategory)}
            />
          </div>

          <div className="fn-form-row">
            <label htmlFor="fn-fi-save">Save As</label>
            <div className="fn-input-with-btn">
              <input
                id="fn-fi-save"
                className="fn-input fn-mono-input"
                value={savePath}
                aria-label="Save As path"
                onChange={(event) => {
                  setUserEditedPath(true);
                  setSavePath(event.currentTarget.value);
                }}
                placeholder="Choose destination path"
              />
              <button className="secondary-button fn-compact-btn" type="button" onClick={() => void handleBrowse()} disabled={submitting !== null}>
                Browse…
              </button>
            </div>
          </div>

          <div className="fn-form-row fn-form-row-offset">
            <span />
            <label className="fn-dialog-checkbox">
              <input
                type="checkbox"
                checked={rememberPath}
                onChange={(event) => setRememberPath(event.currentTarget.checked)}
              />
              <span>Remember this path for this category ({category})</span>
            </label>
          </div>

          {request.kind === "website" && request.websiteCatalog && onChangeWebsiteFormat ? (
            <div className="fn-form-row">
              <label htmlFor="fn-fi-format" title={AUDIO_SOURCE_HONEST_NOTE}>Quality</label>
              {(() => {
                const ladder = buildWebsiteQualityLadder(request.websiteCatalog);
                return (
                  <CustomSelect
                    id="fn-fi-format"
                    value={effectiveWebsiteSelection}
                    ariaLabel="Quality or audio format"
                    title={AUDIO_SOURCE_HONEST_NOTE}
                    disabled={submitting !== null}
                    onChange={(nextKey) => {
                      setError(null);
                      onChangeWebsiteFormat(nextKey);
                    }}
                    groups={[
                      {
                        label: "Video",
                        options: ladder.videoRungs.map((rung) => ({
                          value: rung.key,
                          label: `Video — ${rung.height}p`,
                          hint: rung.disabled && ladder.sourceMaxHeight
                            ? `(Source is ${ladder.sourceMaxHeight}p)`
                            : rung.isSourceRung
                              ? "(Source)"
                              : undefined,
                          meta: rung.estimatedBytes
                            ? `${rung.downscaled ? "~" : ""}${formatBytesHuman(rung.estimatedBytes)}`
                            : undefined,
                          disabled: rung.disabled,
                        })),
                      },
                      {
                        label: "Audio",
                        options: ladder.audioChoices.map((audio) => ({
                          value: audio.key,
                          label: audio.label,
                          hint: audio.hint,
                          meta: audio.estimatedBytes ? `~${formatBytesHuman(audio.estimatedBytes)}` : undefined,
                        })),
                      },
                    ]}
                  />
                );
              })()}
            </div>
          ) : (
            <div className="fn-form-row">
              <label htmlFor="fn-fi-desc">Description</label>
              <input
                id="fn-fi-desc"
                className="fn-input"
                value={description}
                aria-label="Description"
                onChange={(event) => setDescription(event.currentTarget.value)}
                placeholder="Optional note for this download"
              />
            </div>
          )}

          {duplicateMatch && !error && (
            <div className="fn-dialog-duplicate-notice" role="status" data-testid="fileinfo-duplicate-notice">
              <span className="fn-dialog-duplicate-text" title={duplicateMatch.destination}>
                Already downloaded — {duplicateMatch.filename}
              </span>
              <button
                className="secondary-button fn-compact-btn"
                type="button"
                onClick={() => void invoke("open_download_containing_folder", { id: duplicateMatch.id }).catch(() => {})}
              >
                Open folder
              </button>
            </div>
          )}

          {error && <div className="download-entry-error fn-dialog-alert" role="alert">{error}</div>}
        </div>

        <div className="fn-dialog-actions fn-dialog-actions-split">
          <button
            className="secondary-button"
            type="button"
            disabled={submitting !== null}
            onClick={() => void handleSubmit("later")}
          >
            {submitting === "later" ? "Queuing…" : "Download Later"}
          </button>
          <div className="fn-dialog-actions-right">
            <button
              className="test-connection-button"
              type="button"
              disabled={submitting !== null}
              onClick={() => void handleSubmit("start")}
            >
              {submitting === "start" ? "Starting…" : (duplicateMatch ? "Download again" : "Start Download")}
            </button>
            <button
              className="secondary-button"
              type="button"
              disabled={submitting !== null}
              onClick={onCancel}
            >
              Cancel
            </button>
          </div>
        </div>
        {showAutoSortPrompt && (
          <div
            className="fn-autosort-overlay"
            role="dialog"
            aria-modal="true"
            aria-labelledby="fn-autosort-title"
            data-testid="autosort-suggestion-popup"
            onClick={(event) => {
              if (event.target === event.currentTarget) {
                void handleAutoSortChoice(false);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                void handleAutoSortChoice(false);
              }
            }}
          >
            <div className="fn-autosort-card">
              <strong id="fn-autosort-title">Keep music organized?</strong>
              <p>FluxNet can save audio to a Music folder and videos to a Videos folder automatically.</p>
              <div className="fn-autosort-actions">
                <button
                  className="secondary-button fn-compact-btn"
                  type="button"
                  onClick={() => void handleAutoSortChoice(false)}
                >
                  Not now
                </button>
                <button
                  className="test-connection-button fn-compact-btn"
                  type="button"
                  autoFocus
                  onClick={() => void handleAutoSortChoice(true)}
                >
                  Turn on
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function DownloadProgressDialog({
  entry,
  onPause,
  onResume,
  onCancelDownload,
  onClose,
}: {
  entry: DialogDownloadEntry;
  onPause: (id: string) => Promise<void>;
  onResume: (id: string) => Promise<void>;
  onCancelDownload: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [hideDetails, setHideDetails] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const percent = entry.totalBytes && entry.totalBytes > 0
    ? Math.min(100, (entry.downloadedBytes / entry.totalBytes) * 100)
    : null;
  const isFinishing = entry.status === "downloading" && percent !== null && percent >= 100;
  const isConnecting = entry.status === "downloading" && entry.downloadedBytes === 0 && !isFinishing;

  const statusText = (() => {
    if (entry.websiteMedia?.preparing) return "Preparing…";
    switch (entry.status) {
      case "queued": return "Queued…";
      case "downloading": return isFinishing ? "Finishing…" : isConnecting ? "Connecting…" : "Receiving data…";
      case "paused": return "Paused";
      case "completed": return "Download complete";
      case "failed": return "Failed";
      case "cancelled": return "Cancelled";
    }
  })();

  const segments = Array.isArray(entry.segments) ? entry.segments : [];
  const resumeCapability = segments.length > 0 || Boolean(entry.etag || entry.lastModified || entry.websiteMedia)
    ? "Yes"
    : "No";

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fn-dialog-backdrop" role="dialog" aria-modal="true" aria-labelledby="fn-progress-title">
      <div className="panel fn-dialog-card fn-dialog-progress" data-testid="dialog-progress">
        <div className="fn-dialog-header">
          <div className="fn-dialog-title-wrap">
            <div className="eyebrow">ACTIVE TRANSFER</div>
            <h2 id="fn-progress-title" className="fn-title-truncate" title={entry.destination}>
              {isFinishing
                ? `Finishing… · ${entry.filename}`
                : (percent !== null ? `${percent.toFixed(1)}% · ${entry.filename}` : entry.filename)}
            </h2>
          </div>
          <button
            type="button"
            className="fn-dialog-close"
            aria-label="Close progress window"
            title="Close window — download keeps running in the background"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="fn-dialog-body">
          <div className="fn-progress-meta">
            <div><span>URL</span><strong className="fn-mono-truncate" title={entry.url}>{entry.url}</strong></div>
            <div><span>Status</span><strong className={`download-status status-${entry.status}`}>{statusText}</strong></div>
            {!hideDetails && (
              <>
                <div><span>File size</span><strong>{formatBytesHuman(entry.totalBytes)}</strong></div>
                <div>
                  <span>Downloaded</span>
                  <strong>
                    {formatBytesHuman(entry.downloadedBytes)}
                    {percent !== null ? ` (${percent.toFixed(1)}%)` : ""}
                  </strong>
                </div>
                <div><span>Transfer rate</span><strong>{entry.status === "downloading" && !isFinishing ? formatTransferRate(entry.speedBytesPerSecond) : "—"}</strong></div>
                <div><span>Time left</span><strong>{isFinishing ? "A few seconds" : (entry.status === "downloading" ? formatTimeRemaining(entry.remainingSeconds) : "—")}</strong></div>
                <div><span>Resume capability</span><strong>{resumeCapability}</strong></div>
              </>
            )}
          </div>

          <div className="download-progress-track fn-progress-main-bar" aria-label="Overall download progress">
            <span style={{ width: `${percent ?? 0}%` }} />
            {percent === null && entry.status === "downloading" && <i />}
          </div>

          {!hideDetails && segments.length > 0 && (
            <div className="fn-segments-section" data-testid="progress-segments">
              <div className="fn-segments-title">
                <span>Connections ({segments.length})</span>
              </div>
              <div className="fn-segment-combined-bar" aria-label="Per-connection segment overview">
                {segments.map((seg) => {
                  const segTotal = Math.max(1, seg.end - seg.start + 1);
                  const segPct = Math.min(100, (seg.downloaded / segTotal) * 100);
                  return (
                    <div className="fn-segment-slot" key={seg.index}>
                      <span style={{ width: `${segPct}%` }} />
                    </div>
                  );
                })}
              </div>
              <div className="fn-segment-rows">
                {segments.map((seg) => {
                  const segTotal = Math.max(1, seg.end - seg.start + 1);
                  const segPct = Math.min(100, (seg.downloaded / segTotal) * 100);
                  return (
                    <div className="fn-segment-row" key={seg.index}>
                      <span>#{seg.index + 1}</span>
                      <span>{formatBytesHuman(seg.downloaded)} / {formatBytesHuman(segTotal)}</span>
                      <span>{seg.completed ? "Done" : `${segPct.toFixed(0)}%`}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {(entry.error || actionError) && (
            <div className="download-entry-error fn-dialog-alert" role="alert">{actionError ?? entry.error}</div>
          )}
        </div>

        <div className="fn-dialog-actions fn-dialog-actions-split">
          <button
            className="secondary-button"
            type="button"
            onClick={() => setHideDetails((prev) => !prev)}
          >
            {hideDetails ? "Show details" : "Hide details"}
          </button>
          <div className="fn-dialog-actions-right">
            {entry.status === "downloading" && (
              <button className="secondary-button" type="button" disabled={busy} onClick={() => void run(() => onPause(entry.id))}>
                Pause
              </button>
            )}
            {entry.status === "paused" && (
              <button className="test-connection-button" type="button" disabled={busy} onClick={() => void run(() => onResume(entry.id))}>
                Resume
              </button>
            )}
            {["queued", "downloading", "paused"].includes(entry.status) && (
              <button className="fn-btn-danger" type="button" disabled={busy} onClick={() => void run(() => onCancelDownload(entry.id))}>
                Cancel
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function DownloadCompleteDialog({
  entry,
  onDontShowAgainChange,
  onClose,
}: {
  entry: DialogDownloadEntry;
  onDontShowAgainChange: (dontShowAgain: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const bytes = entry.totalBytes ?? entry.downloadedBytes;
  const mb = (bytes / (1024 * 1024)).toFixed(2);

  const runOpen = async (action: () => Promise<unknown>) => {
    setActionError(null);
    try {
      await action();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleDontShow = async (checked: boolean) => {
    setDontShowAgain(checked);
    try {
      await onDontShowAgainChange(checked);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="fn-dialog-backdrop" role="dialog" aria-modal="true" aria-labelledby="fn-complete-title">
      <div className="panel fn-dialog-card fn-dialog-complete" data-testid="dialog-complete">
        <div className="fn-dialog-header">
          <div>
            <div className="eyebrow">TRANSFER FINISHED</div>
            <h2 id="fn-complete-title">Download complete</h2>
          </div>
          <div className="fn-dialog-size-pill">
            <span>Downloaded</span>
            <strong>{mb} MB</strong>
          </div>
        </div>

        <div className="fn-dialog-body">
          <div className="fn-progress-meta">
            <div>
              <span>Downloaded</span>
              <strong>{mb} MB ({bytes.toLocaleString()} bytes)</strong>
            </div>
            <div>
              <span>Address</span>
              <strong className="fn-mono-truncate" title={entry.url}>{entry.url}</strong>
            </div>
            <div>
              <span>The file saved as</span>
              <strong className="fn-mono-truncate" title={entry.destination}>{entry.destination}</strong>
            </div>
          </div>

          <label className="fn-dialog-checkbox">
            <input
              type="checkbox"
              checked={dontShowAgain}
              onChange={(event) => void handleToggleDontShow(event.currentTarget.checked)}
            />
            <span>Don’t show this dialog again</span>
          </label>

          {actionError && <div className="download-entry-error fn-dialog-alert" role="alert">{actionError}</div>}
        </div>

        <div className="fn-dialog-actions">
          <button
            className="test-connection-button"
            type="button"
            onClick={() => void runOpen(() => invoke("open_downloaded_file", { path: entry.destination }))}
          >
            Open
          </button>
          <button
            className="secondary-button"
            type="button"
            onClick={() => void runOpen(() => invoke("open_downloaded_file_with", { path: entry.destination }))}
          >
            Open with…
          </button>
          <button
            className="secondary-button"
            type="button"
            onClick={() => void runOpen(() => invoke("open_download_containing_folder", { id: entry.id }))}
          >
            Open folder
          </button>
          <button className="secondary-button" type="button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
