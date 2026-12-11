import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createBrowserHandoffRunner } from "./browserHandoff.mjs";
import {
  buildWebsiteFormatSelection,
  resolveWebsiteContainerExtension,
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
  [key: string]: unknown;
};

type DialogPhase =
  | { kind: "idle" }
  | { kind: "preparing"; url: string }
  | { kind: "error"; url: string; message: string }
  | { kind: "file-info"; request: PendingFileInfoRequest }
  | { kind: "progress"; entry: DialogDownloadEntry }
  | { kind: "complete"; entry: DialogDownloadEntry };

export function StandaloneDownloadDialog() {
  const [phase, setPhase] = useState<DialogPhase>({ kind: "idle" });
  const [settings, setSettings] = useState<StandaloneAppSettings>({
    defaultDownloadDirectory: null,
    categoryDownloadDirectories: {},
    showDownloadCompleteDialog: true,
    useBrowserLoginForDownloads: false,
  });
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const activeDownloadIdRef = useRef<string | null>(null);
  const runHandoffRef = useRef(createBrowserHandoffRunner());

  const closeWindow = useCallback(async () => {
    activeDownloadIdRef.current = null;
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

  const processHandoff = useCallback(async (resource: StandaloneHandoffResource) => {
    await runHandoffRef.current(resource, async () => {
      activeDownloadIdRef.current = null;
      let latestSettings = settingsRef.current;
      try {
        latestSettings = await invoke<StandaloneAppSettings>("get_app_settings");
        setSettings(latestSettings);
        settingsRef.current = latestSettings;
      } catch {
        // use cached settings
      }

      setPhase({ kind: "preparing", url: resource.url });
      await syncWindowSize(560, 210, "FluxNet — Preparing Download");
      await invoke("show_download_dialog_window").catch(() => {});

      try {
        const downloads = await invoke<DialogDownloadEntry[]>("get_downloads");
        const existing = downloads.find(
          (entry) => entry.url === resource.url && ["queued", "downloading", "paused"].includes(entry.status),
        );
        if (existing) {
          activeDownloadIdRef.current = existing.id;
          setPhase({ kind: "progress", entry: existing });
          await syncWindowSize(580, 410, `FluxNet — ${existing.filename}`);
          return true;
        }

        if (resource.mediaType === "website-video") {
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

          if (discovered) {
            const selectionKey = resource.desiredQuality || "bestAvailable";
            const ext = resolveWebsiteContainerExtension(discovered, selectionKey) ?? "mp4";
            const suggestedFilename = await invoke<string>("get_download_filename", {
              url: resource.url,
              pageTitle: discovered.title || resource.pageTitle,
              pageDomain: resource.pageDomain,
              mediaType: ext,
              preferredFilename: resource.filename ?? null,
              directory: latestSettings.defaultDownloadDirectory,
            });
            setPhase({
              kind: "file-info",
              request: {
                kind: "website",
                url: resource.url,
                filename: suggestedFilename,
                mimeType: ext === "mp3" ? "audio/mpeg" : `video/${ext}`,
                fileSizeBytes: discovered.formats[0]?.fileSize ?? null,
                websiteCatalog: discovered,
                websiteFormatSelection: selectionKey,
                cookieToken: resource.cookieToken ?? null,
              },
            });
            await syncWindowSize(560, 395, "FluxNet — Download File Info");
            await invoke("show_download_dialog_window").catch(() => {});
            return true;
          }

          if (resource.fallbackUrl) {
            const suggestedFilename = await invoke<string>("get_download_filename", {
              url: resource.fallbackUrl,
              pageTitle: resource.pageTitle,
              pageDomain: resource.pageDomain,
              mediaType: "mp4",
              preferredFilename: resource.filename ?? null,
              directory: latestSettings.defaultDownloadDirectory,
            });
            setPhase({
              kind: "file-info",
              request: {
                kind: "direct",
                url: resource.fallbackUrl,
                filename: suggestedFilename,
                mimeType: "video/mp4",
                hlsPlaylist: null,
              },
            });
            await syncWindowSize(560, 395, "FluxNet — Download File Info");
            await invoke("show_download_dialog_window").catch(() => {});
            return true;
          }

          const loginHint = latestSettings.useBrowserLoginForDownloads
            ? "Make sure you are signed in to this site in Chrome and click Download again."
            : "If this video requires login, turn ON Settings → Downloads → \"Use browser login for downloads\" and retry.";
          setPhase({
            kind: "error",
            url: resource.url,
            message: `FluxNet could not extract a downloadable video from this page (${discoverErrorMessage ?? "media unavailable or login-gated"}). ${loginHint}`,
          });
          await syncWindowSize(560, 240, "FluxNet — Download Unavailable");
          return false;
        }

        const effectiveMediaType = resource.mediaType === "video-only" ? "mp4" : resource.mediaType;
        const suggestedFilename = await invoke<string>("get_download_filename", {
          url: resource.url,
          pageTitle: resource.pageTitle,
          pageDomain: resource.pageDomain,
          mediaType: effectiveMediaType,
          preferredFilename: resource.filename ?? null,
          directory: latestSettings.defaultDownloadDirectory,
        });
        setPhase({
          kind: "file-info",
          request: {
            kind: "direct",
            url: resource.url,
            filename: suggestedFilename,
            mimeType: resource.mimeType ?? null,
            fileSizeBytes: resource.totalBytes ?? resource.observedBytes ?? null,
            hlsPlaylist: resource.hlsPlaylist ?? null,
          },
        });
        await syncWindowSize(560, 395, "FluxNet — Download File Info");
        await invoke("show_download_dialog_window").catch(() => {});
        return true;
      } catch (err) {
        setPhase({
          kind: "error",
          url: resource.url,
          message: err instanceof Error ? err.message : String(err),
        });
        await syncWindowSize(560, 240, "FluxNet — Download Error");
        return false;
      }
    });
  }, [syncWindowSize]);

  const handleFileInfoSubmit = useCallback(async (mode: "start" | "later", destination: string) => {
    if (phase.kind !== "file-info") return;
    const req = phase.request;
    let created: DialogDownloadEntry;
    if (req.kind === "website" && req.websiteCatalog) {
      const expectedExtension = resolveWebsiteContainerExtension(
        req.websiteCatalog,
        req.websiteFormatSelection ?? "bestAvailable",
      );
      const validated = validateWebsiteDestinationPath(destination, expectedExtension);
      if (!validated.ok) {
        throw new Error(validated.error);
      }
      created = await invoke<DialogDownloadEntry>("start_website_download", {
        url: req.url,
        destination: validated.destination,
        catalog: req.websiteCatalog,
        selection: buildWebsiteFormatSelection(req.websiteFormatSelection ?? "bestAvailable"),
        cookieToken: req.cookieToken ?? null,
      });
    } else {
      created = await invoke<DialogDownloadEntry>("start_download", {
        url: req.url,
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
  }, [phase, closeWindow, syncWindowSize]);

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
        activeDownloadIdRef.current = null;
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

    // Pull any pending handoff queued while this standalone window was cold-starting.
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
      {phase.kind === "preparing" && (
        <div className="panel fn-dialog-card fn-dialog-fileinfo" data-testid="dialog-preparing">
          <div className="fn-dialog-header">
            <div>
              <div className="eyebrow">FLUXNET DOWNLOAD</div>
              <h2>Preparing download…</h2>
            </div>
          </div>
          <div className="fn-dialog-body">
            <p className="fn-dialog-muted">Inspecting media formats and file details:</p>
            <div className="fn-mono-input fn-standalone-url">{phase.url}</div>
          </div>
          <div className="fn-dialog-actions">
            <button className="secondary-button" type="button" onClick={() => void closeWindow()}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {phase.kind === "error" && (
        <div className="panel fn-dialog-card fn-dialog-fileinfo" data-testid="dialog-error">
          <div className="fn-dialog-header">
            <div>
              <div className="eyebrow">DOWNLOAD UNAVAILABLE</div>
              <h2>Could not prepare download</h2>
            </div>
          </div>
          <div className="fn-dialog-body">
            <div className="download-entry-error fn-dialog-alert" role="alert">{phase.message}</div>
          </div>
          <div className="fn-dialog-actions">
            <button className="secondary-button" type="button" onClick={() => void closeWindow()}>
              Close
            </button>
          </div>
        </div>
      )}

      {phase.kind === "file-info" && (
        <DownloadFileInfoDialog
          request={phase.request}
          defaultDownloadDirectory={settings.defaultDownloadDirectory}
          categoryDirectories={settings.categoryDownloadDirectories ?? {}}
          onRememberCategoryPath={handleRememberCategoryPath}
          onStartDownload={(dest) => handleFileInfoSubmit("start", dest)}
          onDownloadLater={(dest) => handleFileInfoSubmit("later", dest)}
          onCancel={() => void closeWindow()}
        />
      )}

      {phase.kind === "progress" && (
        <DownloadProgressDialog
          entry={phase.entry}
          onPause={(id) => invoke("pause_download", { id })}
          onResume={(id) => invoke("resume_download", { id })}
          onCancelDownload={async (id) => {
            await invoke("cancel_download", { id });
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
