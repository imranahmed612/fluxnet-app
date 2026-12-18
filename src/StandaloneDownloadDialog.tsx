import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createBrowserHandoffRunner } from "./browserHandoff.mjs";
import {
  buildWebsiteFormatSelection,
  formatWebsiteDiscoveryError,
  replaceMediaPathExtension,
  resolveDefaultWebsiteSelection,
  resolveWebsiteContainerExtension,
  resolveWebsiteEstimatedFileSize,
  validateWebsiteDestinationPath,
  type VideoDiscovery,
} from "./websiteDownload.mjs";
import {
  DownloadCompleteDialog,
  DownloadFileInfoDialog,
  DownloadProgressDialog,
  type DialogDownloadEntry,
  type DownloadCategory,
  type PendingFileInfoRequest,
} from "./DownloadDialogs";
import "./App.css";

type StandaloneHandoffResource = {
  handoffId?: string | null;
  url: string;
  mediaType: string;
  pageTitle: string;
  pageDomain: string;
  pageUrl?: string | null;
  fallbackUrl?: string | null;
  desiredQuality?: string | null;
  cookieToken?: string | null;
  filename?: string | null;
  mimeType?: string | null;
  totalBytes?: number | null;
  observedBytes?: number | null;
  hlsPlaylist?: unknown;
  videoOnly?: boolean;
};

type StandaloneAppSettings = {
  defaultDownloadDirectory: string | null;
  categoryDownloadDirectories?: Record<string, string>;
  showDownloadCompleteDialog?: boolean;
  useBrowserLoginForDownloads?: boolean;
  preferredQuality?: string | null;
  sortDownloadsIntoFolders?: boolean;
  autoSortSuggestionShown?: boolean;
  [key: string]: unknown;
};

type DialogPhase =
  | { kind: "idle" }
  | { kind: "file-info"; request: PendingFileInfoRequest; discovering: boolean; discoveryError: string | null; fallbackUrl?: string | null }
  | { kind: "progress"; entry: DialogDownloadEntry }
  | { kind: "complete"; entry: DialogDownloadEntry };

function sanitizeImmediateFilename(rawTitle: string | null | undefined, rawFilename: string | null | undefined, ext: string): string {
  const base = (rawFilename && rawFilename.trim()) || (rawTitle && rawTitle.trim()) || "download";
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "download";
  const stripped = cleaned.replace(/\.(mp4|webm|mp3|mkv|mov|m4v|m4a)$/i, "");
  return `${stripped}.${ext}`;
}

export function StandaloneDownloadDialog() {
  const [phase, setPhase] = useState<DialogPhase>({ kind: "idle" });
  const phaseRef = useRef<DialogPhase>(phase);
  phaseRef.current = phase;

  const [settings, setSettings] = useState<StandaloneAppSettings>({
    defaultDownloadDirectory: null,
    categoryDownloadDirectories: {},
    showDownloadCompleteDialog: true,
    useBrowserLoginForDownloads: false,
  });
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [systemDownloadDir, setSystemDownloadDir] = useState<string | null>(null);
  const systemDownloadDirRef = useRef<string | null>(null);
  systemDownloadDirRef.current = systemDownloadDir;

  const activeDownloadIdRef = useRef<string | null>(null);
  const activeDiscoveryUrlRef = useRef<string | null>(null);
  const activeDiscoverySeqRef = useRef<number>(0);
  const pendingEarlyActionRef = useRef<{ mode: "start" | "later"; destination: string } | null>(null);
  const runHandoffRef = useRef(createBrowserHandoffRunner());

  const closeWindow = useCallback(async () => {
    const discoveryUrl = activeDiscoveryUrlRef.current;
    activeDiscoverySeqRef.current += 1;
    activeDiscoveryUrlRef.current = null;
    pendingEarlyActionRef.current = null;
    activeDownloadIdRef.current = null;
    if (discoveryUrl) {
      void invoke("cancel_website_discovery", { url: discoveryUrl }).catch(() => {});
    }
    setPhase({ kind: "idle" });
    await invoke("close_download_dialog_window").catch(() => {});
  }, []);

  const syncWindowSize = useCallback(async (width: number, height: number, title: string) => {
    await invoke("resize_download_dialog_window", { width, height, title }).catch(() => {});
  }, []);

  const persistSettingsPatch = useCallback(async (patch: Partial<StandaloneAppSettings>) => {
    const current = await invoke<StandaloneAppSettings>("get_app_settings");
    const next = { ...current, ...patch };
    await invoke("save_app_settings", { value: next });
    setSettings(next);
    settingsRef.current = next;
  }, []);

  const handleRememberCategoryPath = useCallback(async (category: DownloadCategory, directory: string) => {
    const currentDirs = settingsRef.current.categoryDownloadDirectories ?? {};
    await persistSettingsPatch({
      categoryDownloadDirectories: { ...currentDirs, [category]: directory },
    });
  }, [persistSettingsPatch]);

  const handleDontShowCompleteAgain = useCallback(async (dontShow: boolean) => {
    await persistSettingsPatch({ showDownloadCompleteDialog: !dontShow });
  }, [persistSettingsPatch]);

  const executeDownloadStart = useCallback(async (
    req: PendingFileInfoRequest,
    mode: "start" | "later",
    destination: string,
    fallbackUrl?: string | null,
  ) => {
    let created: DialogDownloadEntry;
    if (req.kind === "website" && req.websiteCatalog) {
      const resolvedSelection = resolveDefaultWebsiteSelection(
        req.websiteCatalog,
        req.websiteFormatSelection,
        settingsRef.current.preferredQuality ?? null,
      );
      const expectedExtension = resolveWebsiteContainerExtension(
        req.websiteCatalog,
        resolvedSelection,
      ) ?? "mp4";
      const validated = validateWebsiteDestinationPath(destination, expectedExtension);
      if (!validated.ok) {
        throw new Error(validated.error);
      }
      void invoke("remember_preferred_quality", { quality: resolvedSelection }).catch(() => {});
      created = await invoke<DialogDownloadEntry>("start_website_download", {
        url: req.url,
        destination: validated.destination,
        catalog: req.websiteCatalog,
        selection: buildWebsiteFormatSelection(resolvedSelection),
        cookieToken: req.cookieToken ?? null,
      });
    } else {
      const directUrl = req.kind === "website" && fallbackUrl ? fallbackUrl : req.url;
      created = await invoke<DialogDownloadEntry>("start_download", {
        url: directUrl,
        destination,
        hlsPlaylist: req.hlsPlaylist ?? null,
      });
    }

    if (mode === "later") {
      void invoke("pause_download", { id: created.id }).catch(() => {});
      await closeWindow();
      return;
    }

    activeDownloadIdRef.current = created.id;
    setPhase({ kind: "progress", entry: created });
    await syncWindowSize(580, 410, `FluxNet — ${created.filename}`);
  }, [closeWindow, syncWindowSize]);

  const processHandoff = useCallback(async (resource: StandaloneHandoffResource) => {
    await runHandoffRef.current(resource, async () => {
      activeDownloadIdRef.current = null;
      pendingEarlyActionRef.current = null;
      const mySeq = ++activeDiscoverySeqRef.current;

      let latestSettings = settingsRef.current;
      try {
        latestSettings = await invoke<StandaloneAppSettings>("get_app_settings");
        setSettings(latestSettings);
        settingsRef.current = latestSettings;
      } catch {
        // use cached settings
      }
      if (!latestSettings.defaultDownloadDirectory && !systemDownloadDirRef.current) {
        try {
          const sysDir = await invoke<string | null>("get_system_download_directory");
          if (sysDir && sysDir.trim()) {
            setSystemDownloadDir(sysDir.trim());
            systemDownloadDirRef.current = sysDir.trim();
          }
        } catch {
          // ignore
        }
      }

      try {
        const downloads = await invoke<DialogDownloadEntry[]>("get_downloads");
        const existing = downloads.find(
          (entry) => entry.url === resource.url && ["queued", "downloading", "paused"].includes(entry.status),
        );
        if (existing) {
          activeDownloadIdRef.current = existing.id;
          setPhase({ kind: "progress", entry: existing });
          await syncWindowSize(580, 410, `FluxNet — ${existing.filename}`);
          await invoke("show_download_dialog_window").catch(() => {});
          return true;
        }
      } catch {
        // proceed to File Info
      }

      const isWebsite = resource.mediaType === "website-video";
      const selectionKey = resource.desiredQuality || "bestAvailable";
      const immediateExt = isWebsite
        ? (resolveWebsiteContainerExtension(null, selectionKey) ?? "mp4")
        : (resource.mediaType === "video-only" ? "mp4" : (resource.mediaType || "mp4"));
      const immediateFilename = sanitizeImmediateFilename(resource.pageTitle, resource.filename, immediateExt);
      const isAudioExt = (ext: string) => ["mp3", "m4a", "opus", "flac", "wav"].includes(ext);

      // Part 31: Open directly as File Info on Frame 1 — NO "Preparing download" window/state!
      const initialRequest: PendingFileInfoRequest = {
        kind: isWebsite ? "website" : "direct",
        url: resource.url,
        filename: immediateFilename,
        mimeType: isAudioExt(immediateExt) ? `audio/${immediateExt === "mp3" ? "mpeg" : immediateExt}` : (resource.mimeType ?? `video/${immediateExt}`),
        fileSizeBytes: resource.totalBytes ?? resource.observedBytes ?? null,
        hlsPlaylist: resource.hlsPlaylist ?? null,
        websiteCatalog: null,
        websiteFormatSelection: isWebsite ? selectionKey : null,
        cookieToken: resource.cookieToken ?? null,
      };

      setPhase({
        kind: "file-info",
        request: initialRequest,
        discovering: isWebsite,
        discoveryError: null,
        fallbackUrl: resource.fallbackUrl ?? null,
      });
      await syncWindowSize(560, 395, "FluxNet — Download File Info");
      await invoke("show_download_dialog_window").catch(() => {});

      // Non-blocking: for website-video, resolve discovery (reusing backend 5-min pre-discovery cache!)
      if (isWebsite) {
        activeDiscoveryUrlRef.current = resource.url;
        void (async () => {
          let discovered: VideoDiscovery | null = null;
          let discoverErrorMessage: string | null = null;
          try {
            discovered = await invoke<VideoDiscovery>("discover_website_media", {
              url: resource.url,
              cookieToken: resource.cookieToken ?? null,
            });
          } catch (discoverError) {
            discoverErrorMessage = discoverError instanceof Error
              ? discoverError.message
              : String(discoverError);
          }

          if (activeDiscoverySeqRef.current !== mySeq) return;
          activeDiscoveryUrlRef.current = null;

          if (discovered) {
            const resolvedSelection = resolveDefaultWebsiteSelection(
              discovered,
              selectionKey,
              latestSettings.preferredQuality ?? null,
            );
            const ext = resolveWebsiteContainerExtension(discovered, resolvedSelection) ?? immediateExt;
            const resolvedSize = resolveWebsiteEstimatedFileSize(discovered, resolvedSelection);
            const updatedFilename = replaceMediaPathExtension(initialRequest.filename, ext);
            const updatedRequest: PendingFileInfoRequest = {
              ...initialRequest,
              filename: updatedFilename,
              mimeType: isAudioExt(ext) ? `audio/${ext === "mp3" ? "mpeg" : ext}` : `video/${ext}`,
              fileSizeBytes: resolvedSize,
              websiteCatalog: discovered,
              websiteFormatSelection: resolvedSelection,
            };

            const queuedAction = pendingEarlyActionRef.current;
            pendingEarlyActionRef.current = null;
            if (queuedAction) {
              try {
                const syncedDest = replaceMediaPathExtension(queuedAction.destination, ext);
                await executeDownloadStart(updatedRequest, queuedAction.mode, syncedDest, resource.fallbackUrl);
                return;
              } catch (startErr) {
                setPhase({
                  kind: "file-info",
                  request: updatedRequest,
                  discovering: false,
                  discoveryError: startErr instanceof Error ? startErr.message : String(startErr),
                  fallbackUrl: resource.fallbackUrl ?? null,
                });
                return;
              }
            }

            setPhase((current) => (
              current.kind === "file-info"
                ? { ...current, request: updatedRequest, discovering: false, discoveryError: null }
                : current
            ));
            return;
          }

          if (resource.fallbackUrl) {
            const fallbackRequest: PendingFileInfoRequest = {
              kind: "direct",
              url: resource.fallbackUrl,
              filename: immediateFilename,
              mimeType: "video/mp4",
              fileSizeBytes: initialRequest.fileSizeBytes,
              hlsPlaylist: null,
            };
            const queuedAction = pendingEarlyActionRef.current;
            pendingEarlyActionRef.current = null;
            if (queuedAction) {
              try {
                await executeDownloadStart(fallbackRequest, queuedAction.mode, queuedAction.destination, resource.fallbackUrl);
                return;
              } catch (startErr) {
                setPhase({
                  kind: "file-info",
                  request: fallbackRequest,
                  discovering: false,
                  discoveryError: startErr instanceof Error ? startErr.message : String(startErr),
                });
                return;
              }
            }
            setPhase((current) => (
              current.kind === "file-info"
                ? { ...current, request: fallbackRequest, discovering: false, discoveryError: null }
                : current
            ));
            return;
          }

          const errMsg = formatWebsiteDiscoveryError(
            discoverErrorMessage,
            latestSettings.useBrowserLoginForDownloads,
          );
          pendingEarlyActionRef.current = null;
          setPhase((current) => (
            current.kind === "file-info"
              ? { ...current, discovering: false, discoveryError: errMsg }
              : { kind: "file-info", request: initialRequest, discovering: false, discoveryError: errMsg }
          ));
        })();
      }

      return true;
    });
  }, [syncWindowSize, executeDownloadStart]);

  const handleFileInfoSubmit = useCallback(async (mode: "start" | "later", destination: string) => {
    const cur = phaseRef.current;
    if (cur.kind !== "file-info") return;

    // Part 31: If user clicks Start Download / Download Later BEFORE discovery completes,
    // queue their intent and fire automatically the moment discovery finishes!
    if (cur.request.kind === "website" && cur.discovering && !cur.request.websiteCatalog) {
      pendingEarlyActionRef.current = { mode, destination };
      if (mode === "start") {
        // Show immediate progress transition in the same window while discovery completes
        const filename = destination.split(/[\\/]/).pop() || cur.request.filename;
        setPhase({
          kind: "progress",
          entry: {
            id: "pending-discovery",
            url: cur.request.url,
            destination,
            filename,
            status: "queued",
            totalBytes: cur.request.fileSizeBytes ?? null,
            downloadedBytes: 0,
            speedBytesPerSecond: 0,
            elapsedMs: 0,
            remainingSeconds: null,
            error: null,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
            attempts: 0,
            websiteMedia: {
              formatId: "",
              container: cur.request.mimeType === "audio/mpeg" ? "mp3" : "mp4",
              preparing: true,
            },
          },
        });
        await syncWindowSize(580, 410, `FluxNet — ${filename}`);
      }
      return;
    }

    await executeDownloadStart(cur.request, mode, destination, cur.fallbackUrl);
  }, [executeDownloadStart, syncWindowSize]);

  useEffect(() => {
    let disposed = false;
    let unlistenHandoff: (() => void) | undefined;
    let unlistenUpdate: (() => void) | undefined;
    let unlistenReset: (() => void) | undefined;

    void invoke<StandaloneAppSettings>("get_app_settings")
      .then((loaded) => {
        if (!disposed) {
          setSettings(loaded);
          settingsRef.current = loaded;
        }
      })
      .catch(() => {});

    void listen<StandaloneHandoffResource>("standalone-dialog-handoff", (event) => {
      if (!disposed && event.payload) {
        void processHandoff(event.payload);
      }
    }).then((stop) => {
      if (disposed) stop();
      else unlistenHandoff = stop;
    });

    void listen("standalone-dialog-reset", () => {
      if (!disposed) {
        const discoveryUrl = activeDiscoveryUrlRef.current;
        activeDiscoverySeqRef.current += 1;
        activeDiscoveryUrlRef.current = null;
        pendingEarlyActionRef.current = null;
        activeDownloadIdRef.current = null;
        if (discoveryUrl) {
          void invoke("cancel_website_discovery", { url: discoveryUrl }).catch(() => {});
        }
        setPhase({ kind: "idle" });
      }
    }).then((stop) => {
      if (disposed) stop();
      else unlistenReset = stop;
    });

    void listen<DialogDownloadEntry>("download-manager-update", (event) => {
      if (disposed) return;
      const incoming = event.payload;
      if (!activeDownloadIdRef.current || incoming.id !== activeDownloadIdRef.current) return;
      if (incoming.status === "completed") {
        activeDownloadIdRef.current = null;
        if (settingsRef.current.showDownloadCompleteDialog !== false) {
          setPhase({ kind: "complete", entry: incoming });
          void syncWindowSize(540, 315, "FluxNet — Download Complete");
          void invoke("show_download_dialog_window").catch(() => {});
        } else {
          void closeWindow();
        }
        return;
      }
      if (incoming.status === "cancelled") {
        void closeWindow();
        return;
      }
      setPhase((current) => (current.kind === "progress" ? { kind: "progress", entry: incoming } : current));
    }).then((stop) => {
      if (disposed) stop();
      else unlistenUpdate = stop;
    });

    void invoke<StandaloneHandoffResource | null>("take_pending_dialog_handoff")
      .then((pending) => {
        if (!disposed && pending) {
          void processHandoff(pending);
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlistenHandoff?.();
      unlistenUpdate?.();
      unlistenReset?.();
    };
  }, [processHandoff, syncWindowSize, closeWindow]);

  return (
    <div className="fn-standalone-root" data-testid="standalone-download-dialog-root">
      {phase.kind === "file-info" && (
        <DownloadFileInfoDialog
          request={phase.request}
          defaultDownloadDirectory={settings.defaultDownloadDirectory || systemDownloadDir}
          categoryDirectories={settings.categoryDownloadDirectories ?? {}}
          preferredQuality={settings.preferredQuality ?? null}
          sortDownloadsIntoFolders={Boolean(settings.sortDownloadsIntoFolders)}
          autoSortSuggestionShown={Boolean(settings.autoSortSuggestionShown)}
          onAutoSortSuggestionDecision={async (enableAutoSort) => {
            setSettings((cur) => ({
              ...cur,
              autoSortSuggestionShown: true,
              sortDownloadsIntoFolders: enableAutoSort ? true : cur.sortDownloadsIntoFolders,
            }));
            settingsRef.current = {
              ...settingsRef.current,
              autoSortSuggestionShown: true,
              sortDownloadsIntoFolders: enableAutoSort ? true : settingsRef.current.sortDownloadsIntoFolders,
            };
            await invoke("record_auto_sort_suggestion", { enableAutoSort }).catch(() => {});
          }}
          discovering={phase.discovering}
          discoveryError={phase.discoveryError}
          onRememberCategoryPath={handleRememberCategoryPath}
          onChangeWebsiteFormat={(nextKey) => {
            void invoke("remember_preferred_quality", { quality: nextKey }).catch(() => {});
            setPhase((current) => {
              if (current.kind !== "file-info" || !current.request.websiteCatalog) return current;
              const ext = resolveWebsiteContainerExtension(current.request.websiteCatalog, nextKey) ?? "mp4";
              const nextSize = resolveWebsiteEstimatedFileSize(current.request.websiteCatalog, nextKey);
              const nextFilename = replaceMediaPathExtension(current.request.filename, ext);
              const isAudio = ["mp3", "m4a", "opus", "flac", "wav"].includes(ext);
              return {
                ...current,
                request: {
                  ...current.request,
                  filename: nextFilename,
                  mimeType: isAudio ? `audio/${ext === "mp3" ? "mpeg" : ext}` : `video/${ext}`,
                  fileSizeBytes: nextSize,
                  websiteFormatSelection: nextKey,
                },
              };
            });
          }}
          onStartDownload={(dest) => handleFileInfoSubmit("start", dest)}
          onDownloadLater={(dest) => handleFileInfoSubmit("later", dest)}
          onCancel={() => void closeWindow()}
        />
      )}

      {phase.kind === "progress" && (
        <DownloadProgressDialog
          entry={phase.entry}
          onPause={(id) => (id === "pending-discovery" ? Promise.resolve() : invoke("pause_download", { id }))}
          onResume={(id) => (id === "pending-discovery" ? Promise.resolve() : invoke("resume_download", { id }))}
          onCancelDownload={async (id) => {
            if (id !== "pending-discovery") {
              await invoke("cancel_download", { id });
            }
            await closeWindow();
          }}
          onClose={() => void closeWindow()}
        />
      )}

      {phase.kind === "complete" && (
        <DownloadCompleteDialog
          entry={phase.entry}
          onDontShowAgainChange={handleDontShowCompleteAgain}
          onClose={() => void closeWindow()}
        />
      )}
    </div>
  );
}
