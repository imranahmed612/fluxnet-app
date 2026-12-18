import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CustomSelect } from "./CustomSelect";
import {
  Activity,
  ArrowRight,
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  FolderOpen,
  Gauge,
  Globe,
  LayoutDashboard,
  Link,
  Network,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Settings,
  Shield,
  Signal,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
  Upload,
  Video,
  X,
} from "lucide-react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { createBrowserHandoffRunner } from "./browserHandoff.mjs";
import {
  AUDIO_SOURCE_HONEST_NOTE,
  buildWebsiteFormatSelection,
  buildWebsiteQualityLadder,
  canRetryDownloadDirectly,
  formatDiscoveredFormatDetails,
  replaceMediaPathExtension,
  resolveDefaultWebsiteSelection,
  resolveWebsiteContainerExtension,
  resolveWebsiteEstimatedFileSize,
  formatWebsiteDiscoveryError,
  validateWebsiteDestinationPath,
  validateWebsitePageUrl,
  type VideoDiscovery,
  type WebsiteMediaInfo,
} from "./websiteDownload.mjs";
import fluxnetSymbol from "./assets/fluxnet-symbol-128.png";
import {
  DownloadCompleteDialog,
  DownloadFileInfoDialog,
  DownloadProgressDialog,
  type DownloadCategory,
  type DownloadSegmentInfo,
  type PendingFileInfoRequest,
} from "./DownloadDialogs";
import { LiveConnectionsPanel } from "./LiveConnectionsPanel";
import "./App.css";

type IconName =
  | "dashboard"
  | "interfaces"
  | "speed"
  | "analysis"
  | "monitor"
  | "settings"
  | "globe"
  | "download"
  | "video"
  | "upload"
  | "latency"
  | "packet"
  | "arrow"
  | "signal"
  | "chevron"
  | "refresh";

type NetworkInterface = {
  name: string;
  adapterType: string | null;
  description: string | null;
  category: string;
  isVirtual: boolean;
  operationalStatus: string;
  macAddress: string | null;
  ipv4Address: string | null;
  ipv4Addresses: string[];
  ipv4IsLinkLocal: boolean;
  ipv6Addresses: string[];
  gatewayAddresses: string[];
  defaultGateway: string | null;
  dnsServers: string[];
  linkSpeedMbps: number | null;
  bytesReceived: string | null;
  bytesSent: string | null;
  downloadMbps: number | null;
  uploadMbps: number | null;
  wifiSsid: string | null;
  wifiSignalQuality: number | null;
  wifiFrequencyMhz: number | null;
  wifiReceiveMbps: number | null;
  wifiTransmitMbps: number | null;
  wifiError: string | null;
  dataWarning: string | null;
};

type ConnectivityProbe = {
  attempt: number;
  status: string;
  latencyMs: number | null;
  detail: string | null;
};

type ConnectivityDiagnostic = {
  hostname: string;
  status: "success" | "timeout" | "dnsResolutionFailed" | "noIpv4Address" | "unreachable";
  resolvedIpv4: string | null;
  attempts: number;
  successfulAttempts: number;
  packetLossPercent: number | null;
  minLatencyMs: number | null;
  averageLatencyMs: number | null;
  maxLatencyMs: number | null;
  probes: ConnectivityProbe[];
  message: string | null;
};

type QualityProbe = {
  target: string;
  timestampMs: number;
  status: string;
  latencyMs: number | null;
  detail: string | null;
};

type QualityStats = {
  samples: number;
  packetLossPercent: number | null;
  minLatencyMs: number | null;
  averageLatencyMs: number | null;
  maxLatencyMs: number | null;
};

type QualityMonitorUpdate = {
  probe: QualityProbe;
  rollingStats: QualityStats;
  qualityRating: {
    level: "excellent" | "good" | "fair" | "poor" | "disconnected" | "noData";
    explanation: string;
  };
  interfaces: NetworkInterface[];
  downloadMbps: number;
  uploadMbps: number;
  interfaceError: string | null;
};

type QualityMonitorStatus = {
  status: "stopped" | "error";
  message: string | null;
};

type QualityAlertSettings = {
  enabled: boolean;
  failureThreshold: number;
  cooldownSeconds: number;
};

type QualityMonitorSnapshot = {
  running: boolean;
  target: string;
  intervalSeconds: number;
  history: QualityProbe[];
  rollingStats: QualityStats;
  qualityRating: QualityMonitorUpdate["qualityRating"];
  alertSettings: QualityAlertSettings;
};

type BdixAnalysisResult = {
  hostname: string;
  status: "success" | "partial" | "timeout" | "dnsResolutionFailed" | "noAddress" | "unreachable";
  resolvedAddresses: string[];
  probedAddress: string | null;
  attempts: number;
  successfulAttempts: number;
  packetLossPercent: number | null;
  minLatencyMs: number | null;
  averageLatencyMs: number | null;
  maxLatencyMs: number | null;
  probes: ConnectivityProbe[];
  message: string | null;
  timestampMs: number;
};

type SavedBdixServer = {
  id: string;
  name: string;
  target: string;
  verificationSource: string;
  verificationNotes: string;
  verified: boolean;
};

type SpeedTestProgress = {
  phase: "download" | "upload";
  bytesTransferred: number;
  totalBytes: number;
  percent: number;
  elapsedMs: number;
};

type SpeedTestResult = {
  endpoint: string;
  downloadMbps: number;
  uploadMbps: number;
  downloadElapsedMs: number;
  uploadElapsedMs: number;
  elapsedMs: number;
  downloadBytes: number;
  uploadBytes: number;
};

type DownloadEntry = {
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

type DownloadSettings = {
  maxConcurrent: number;
  bandwidthLimitMbps: number;
  notifyOnComplete: boolean;
  notifyOnFailure: boolean;
};

type MediaToolInfo = {
  tool: "yt-dlp" | "ffmpeg" | "ffprobe";
  path: string | null;
  status: "verified" | "downloading" | "missing" | "invalid";
  downloadUrl: string;
  expectedSha256: string;
  message: string | null;
};

type AppSettings = {
  launchOnStartup: boolean;
  minimizeToTray: boolean;
  startMinimized: boolean;
  theme: "dark" | "light" | "system";
  defaultDownloadDirectory: string | null;
  networkIntervalSeconds: number;
  pingTimeoutMs: number;
  networkAlertsEnabled: boolean;
  networkAlertFailureThreshold: number;
  networkAlertCooldownSeconds: number;
  autoCheckUpdates: boolean;
  ytdlpToolPath?: string | null;
  ytdlpToolStatus?: string | null;
  ffmpegToolPath?: string | null;
  ffmpegToolStatus?: string | null;
  ffprobeToolPath?: string | null;
  ffprobeToolStatus?: string | null;
  categoryDownloadDirectories?: Record<string, string>;
  showDownloadCompleteDialog?: boolean;
  useBrowserLoginForDownloads?: boolean;
  preferredQuality?: string | null;
  sortDownloadsIntoFolders?: boolean;
  autoSortSuggestionShown?: boolean;
};

const DEFAULT_APP_SETTINGS: AppSettings = {
  launchOnStartup: false,
  minimizeToTray: true,
  startMinimized: false,
  theme: "dark",
  defaultDownloadDirectory: null,
  networkIntervalSeconds: 1,
  pingTimeoutMs: 5000,
  networkAlertsEnabled: false,
  networkAlertFailureThreshold: 3,
  networkAlertCooldownSeconds: 300,
  autoCheckUpdates: false,
  ytdlpToolPath: null,
  ytdlpToolStatus: null,
  ffmpegToolPath: null,
  ffmpegToolStatus: null,
  ffprobeToolPath: null,
  ffprobeToolStatus: null,
  categoryDownloadDirectories: {},
  showDownloadCompleteDialog: true,
  useBrowserLoginForDownloads: false,
  preferredQuality: null,
  sortDownloadsIntoFolders: false,
  autoSortSuggestionShown: false,
};

type UpdateStatus =
  | "unavailable"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "installing"
  | "restart-required"
  | "failed";

function formatUpdateBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

type IconProps = {
  name: IconName;
  size?: number;
};

const navigation: { label: string; icon: IconName }[] = [
  { label: "Downloads", icon: "download" },
  { label: "Network", icon: "monitor" },
  { label: "Settings", icon: "settings" },
];

function Icon({ name, size = 18 }: IconProps) {
  const props = { size, strokeWidth: 1.75, "aria-hidden": true as const };
  switch (name) {
    case "dashboard": return <LayoutDashboard {...props} />;
    case "interfaces": return <Network {...props} />;
    case "speed": return <Gauge {...props} />;
    case "analysis": return <TrendingUp {...props} />;
    case "monitor": return <Activity {...props} />;
    case "settings": return <Settings {...props} />;
    case "globe": return <Globe {...props} />;
    case "download": return <Download {...props} />;
    case "video": return <Video {...props} />;
    case "upload": return <Upload {...props} />;
    case "latency": return <Activity {...props} />;
    case "packet": return <Shield {...props} />;
    case "arrow": return <ArrowRight {...props} />;
    case "signal": return <Signal {...props} />;
    case "chevron": return <ChevronRight {...props} />;
    case "refresh": return <RefreshCw {...props} />;
  }
}

function BrandMark() {
  return <img className="brand-mark" src={fluxnetSymbol} alt="" aria-hidden="true" />;
}

function Sidebar({
  activePage,
  onNavigate,
  interfaceSummary: _interfaceSummary,
  navigationDisabled,
  installedVersion,
}: {
  activePage: string;
  onNavigate: (page: string) => void;
  interfaceSummary: string;
  navigationDisabled: boolean;
  installedVersion: string | null;
}) {
  return (
    <aside className="sidebar">
      <a
        className="brand"
        href="#"
        aria-disabled={navigationDisabled}
        onClick={(event) => {
          event.preventDefault();
          if (!navigationDisabled) onNavigate("Downloads");
        }}
      >
        <BrandMark />
        <span className="brand-name">flux<span>net</span></span>
      </a>

      <nav className="navigation" aria-label="Main navigation">
        {navigation.map((item) => (
          <button
            className={`nav-item${activePage === item.label ? " active" : ""}`}
            key={item.label}
            onClick={() => onNavigate(item.label)}
            disabled={navigationDisabled}
            type="button"
          >
            <Icon name={item.icon} size={18} />
            <span>{item.label}</span>
            {activePage === item.label && <span className="active-indicator" />}
          </button>
        ))}
      </nav>

      <div className="sidebar-bottom">
        <div className="sidebar-footer">
          <span>FluxNet v{installedVersion ?? "..."}</span>
          <span className="sidebar-credit">
            Developed by <strong>Imran</strong>
          </span>
        </div>
      </div>
    </aside>
  );
}

function MetricCard({
  title,
  icon,
  detail,
  value,
}: {
  title: string;
  icon: IconName;
  detail: string;
  value: number | null;
}) {
  const unit = title === "Latency" ? "ms" : title === "Packet loss" ? "%" : "Mbps";
  return (
    <article className="metric-card">
      <div className="metric-top">
        <span className="metric-icon"><Icon name={icon} size={18} /></span>
        <span className="metric-title">{title}</span>
        <span className={value === null ? "unavailable-dot" : "available-dot"} title={value === null ? "Waiting for telemetry" : "Live Windows telemetry"} />
      </div>
      <div className="metric-value">{value === null ? "—" : value.toFixed(2)}<span className="metric-unit"> {unit}</span></div>
      <div className="metric-bottom">
        <span>{detail}</span>
        <span className={value === null ? "metric-unavailable" : "metric-available"}>{value === null ? "Waiting" : "Live"}</span>
      </div>
    </article>
  );
}

function InterfacePanel({
  interfaces,
  isLoading,
  error,
  onRefresh,
}: {
  interfaces: NetworkInterface[] | null;
  isLoading: boolean;
  error: string | null;
  onRefresh: () => void;
}) {
  return (
    <section className="panel interface-panel">
      <div className="panel-heading">
        <div>
          <div className="eyebrow">YOUR CONNECTION</div>
          <h2>Network interfaces</h2>
        </div>
        <button
          className="refresh-button"
          type="button"
          onClick={onRefresh}
          disabled={isLoading}
          aria-label="Refresh network interfaces"
        >
          <Icon name="refresh" size={14} />
          {isLoading ? "Scanning" : "Refresh"}
        </button>
      </div>
      {error && (
        <div className="interface-error" role="alert">
          <strong>Unable to read network interfaces</strong>
          <span>{error}</span>
        </div>
      )}
      {isLoading && interfaces === null && (
        <div className="interface-message">Reading Windows network adapters…</div>
      )}
      {!isLoading && !error && interfaces?.length === 0 && (
        <div className="interface-message">
          <strong>No network interfaces found</strong>
          <span>Windows did not return any network adapters for this device.</span>
        </div>
      )}
      {interfaces && interfaces.length > 0 && (
        <div className="interface-list">
          {interfaces.map((networkInterface) => (
            <article className="network-interface" key={networkInterface.name}>
              <div className="interface-name">
                <span className="empty-icon"><Icon name="interfaces" size={20} /></span>
                <div>
                  <strong>{networkInterface.name}</strong>
                  <span>{networkInterface.adapterType ?? "Adapter type unavailable"}</span>
                </div>
                <span
                  className={`interface-status${networkInterface.operationalStatus === "Up" ? " is-up" : ""}`}
                >
                  <i />
                  {networkInterface.operationalStatus}
                </span>
              </div>
              <div className="interface-details">
                <InterfaceDetail
                  label="Local IPv4"
                  value={networkInterface.ipv4Address}
                  isLinkLocal={networkInterface.ipv4IsLinkLocal}
                />
                <InterfaceDetail label="Default gateway" value={networkInterface.defaultGateway} />
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function InterfaceDetail({
  label,
  value,
  isLinkLocal = false,
}: {
  label: string;
  value: string | null;
  isLinkLocal?: boolean;
}) {
  return (
    <div className="interface-detail">
      <span>{label}</span>
      {value ? (
        <>
          <strong>{value}</strong>
          {isLinkLocal && (
            <small className="link-local-warning">
              Link-local address. DHCP may not have assigned an address; internet access may be unavailable.
            </small>
          )}
        </>
      ) : <em>Unavailable</em>}
    </div>
  );
}

function DiagnosticPanel({
  hostname,
  onHostnameChange,
  diagnostic,
  isLoading,
  error,
  onTest,
}: {
  hostname: string;
  onHostnameChange: (hostname: string) => void;
  diagnostic: ConnectivityDiagnostic | null;
  isLoading: boolean;
  error: string | null;
  onTest: () => void;
}) {
  const statusLabel = diagnostic?.status === "success"
    ? "Reachable"
    : diagnostic?.status === "timeout"
      ? "No echo replies"
      : diagnostic?.status === "dnsResolutionFailed"
        ? "DNS resolution failed"
        : diagnostic?.status === "noIpv4Address"
          ? "No IPv4 address"
          : diagnostic?.status === "unreachable"
            ? "Destination unreachable"
            : null;

  return (
    <section className="panel diagnostic-panel" aria-labelledby="diagnostic-heading">
      <div className="panel-heading">
        <div>
          <div className="eyebrow">ACTIVE REACHABILITY TEST</div>
          <h2 id="diagnostic-heading">Internet connectivity</h2>
        </div>
        <span className="diagnostic-probe-note">4 ICMP echo attempts · IPv4</span>
      </div>
      <p className="diagnostic-description">
        Sends real ICMP echo requests and measures replies. Interface status alone does not confirm internet access.
      </p>
      <form
        className="diagnostic-form"
        onSubmit={(event) => {
          event.preventDefault();
          onTest();
        }}
      >
        <label className="diagnostic-input-label" htmlFor="diagnostic-host">
          Hostname or IPv4 address
        </label>
        <div className="diagnostic-controls">
          <input
            id="diagnostic-host"
            autoComplete="url"
            maxLength={253}
            onChange={(event) => onHostnameChange(event.currentTarget.value)}
            placeholder="1.1.1.1 or example.com"
            value={hostname}
          />
          <button className="test-connection-button" type="submit" disabled={isLoading || !hostname.trim()}>
            <Icon name="latency" size={16} />
            {isLoading ? "Testing…" : "Test Connection"}
          </button>
        </div>
      </form>
      {isLoading && (
        <div className="diagnostic-message is-pending" role="status">
          Resolving the host and sending ICMP probes. This can take a few seconds.
        </div>
      )}
      {!isLoading && error && (
        <div className="diagnostic-message is-error" role="alert">
          <strong>Diagnostic could not run</strong>
          <span>{error}</span>
        </div>
      )}
      {!isLoading && diagnostic && (
        <div className={`diagnostic-result is-${diagnostic.status}`}>
          <div className="diagnostic-result-header">
            <div>
              <span className="diagnostic-result-label">RESULT FOR {diagnostic.hostname}</span>
              <strong>{statusLabel ?? "Diagnostic unavailable"}</strong>
            </div>
            {diagnostic.resolvedIpv4 && (
              <span className="resolved-address">IPv4 · {diagnostic.resolvedIpv4}</span>
            )}
          </div>
          {diagnostic.message && <p className="diagnostic-result-message">{diagnostic.message}</p>}
          {diagnostic.attempts > 0 && (
            <>
              <div className="diagnostic-stats">
                <DiagnosticStat
                  label="Packet loss"
                  value={diagnostic.packetLossPercent === null
                    ? "Unavailable"
                    : `${diagnostic.packetLossPercent.toFixed(0)}%`}
                />
                <DiagnosticStat
                  label="Average latency"
                  value={diagnostic.averageLatencyMs === null
                    ? "—"
                    : `${diagnostic.averageLatencyMs.toFixed(1)} ms`}
                />
                <DiagnosticStat
                  label="Successful probes"
                  value={`${diagnostic.successfulAttempts} / ${diagnostic.attempts}`}
                />
              </div>
              <div className="probe-results" aria-label="Probe results">
                {diagnostic.probes.map((probe) => (
                  <span
                    className={`probe-result is-${probe.status}`}
                    key={probe.attempt}
                    title={probe.detail ?? `Attempt ${probe.attempt}: ${probe.status}`}
                  >
                    {probe.status === "success" && probe.latencyMs !== null
                      ? `${probe.latencyMs.toFixed(1)} ms`
                      : probe.status === "timeout" ? "Timeout" : "Failed"}
                  </span>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

function DiagnosticStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="diagnostic-stat">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function QuickActions({ onNavigate }: { onNavigate: (page: string) => void }) {
  return (
    <section className="panel quick-panel">
      <div className="eyebrow">TOOLS</div>
      <h2>Quick access</h2>
      <button
        className="quick-action"
        onClick={() => {
          onNavigate("Network Monitoring");
          window.setTimeout(() => {
            document.getElementById("network-speed-test-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
          }, 60);
        }}
        type="button"
      >
        <span className="quick-action-icon"><Icon name="speed" size={18} /></span>
        <span><strong>Run a speed test</strong><small>Measure your connection performance</small></span>
        <Icon name="chevron" size={17} />
      </button>
      <button className="quick-action" onClick={() => onNavigate("BDIX Analysis")} type="button">
        <span className="quick-action-icon"><Icon name="analysis" size={18} /></span>
        <span><strong>Analyze server reachability</strong><small>ICMP does not verify BDIX status</small></span>
        <Icon name="chevron" size={17} />
      </button>
    </section>
  );
}

export function _UnusedLegacyDashboard({
  onNavigate,
  interfaces,
  isLoading,
  error,
  onRefresh,
  diagnosticHostname,
  onDiagnosticHostnameChange,
  diagnostic,
  isDiagnosticLoading,
  diagnosticError,
  onTestConnection,
  telemetry,
}: {
  onNavigate: (page: string) => void;
  interfaces: NetworkInterface[] | null;
  isLoading: boolean;
  error: string | null;
  onRefresh: () => void;
  diagnosticHostname: string;
  onDiagnosticHostnameChange: (hostname: string) => void;
  diagnostic: ConnectivityDiagnostic | null;
  isDiagnosticLoading: boolean;
  diagnosticError: string | null;
  onTestConnection: () => void;
  telemetry: QualityMonitorUpdate | null;
}) {
  const operationalCount = interfaces?.filter(
    (networkInterface) => networkInterface.operationalStatus === "Up",
  ).length ?? 0;
  const connectionHeading = isLoading
    ? "Reading network interfaces…"
    : error
      ? "Interface detection unavailable"
      : interfaces?.length
        ? `${interfaces.length} network interface${interfaces.length === 1 ? "" : "s"} detected`
        : "No network interfaces found";
  const connectionDescription = isLoading
    ? "Querying Windows for available network adapters."
    : error
      ? "Windows adapters could not be read. Interface state does not indicate internet reachability."
      : interfaces?.length
        ? `${operationalCount} operational adapter${operationalCount === 1 ? "" : "s"}. Adapter state does not confirm internet access.`
        : "Windows did not return any network adapters for this device.";
  const connectionState = isLoading
    ? "SCANNING"
    : error
      ? "SCAN FAILED"
      : interfaces?.length
        ? "DETECTED"
        : "NO INTERFACES";

  return (
    <>
      <header className="page-header">
        <div>
          <div className="eyebrow">OVERVIEW</div>
          <h1>Network dashboard</h1>
          <p className="page-subtitle">A clear view of your network, all in one place.</p>
        </div>
        <div className="header-meta">
          <div className="live-indicator"><span /> INTERFACE SCAN</div>
          <div className="updated-label">
            {isLoading ? "Scanning Windows interfaces…" : error ? "Last scan failed" : "Read-only detection"}
          </div>
        </div>
      </header>

      <section className="connection-banner" aria-label="Network adapter status">
        <div className="connection-symbol"><Icon name="interfaces" size={23} /></div>
        <div className="connection-copy">
          <span className="connection-label">ADAPTER INVENTORY</span>
          <strong>{connectionHeading}</strong>
          <span>{connectionDescription}</span>
        </div>
        <div className={`connection-state${!isLoading && !error && interfaces?.length ? " is-detected" : ""}`}>
          <span /> {connectionState}
        </div>
        <div className="banner-decoration" aria-hidden="true">
          <span /><span /><span /><span /><span /><span /><span />
        </div>
      </section>

      <DiagnosticPanel
        hostname={diagnosticHostname}
        onHostnameChange={onDiagnosticHostnameChange}
        diagnostic={diagnostic}
        isLoading={isDiagnosticLoading}
        error={diagnosticError}
        onTest={onTestConnection}
      />

      <div className="section-title-row">
        <div>
          <div className="eyebrow">PERFORMANCE</div>
          <h2>Connection metrics</h2>
        </div>
        <span className="data-note"><span /> Shared Windows network telemetry</span>
      </div>

      <div className="metrics-grid">
        <MetricCard title="Latency" icon="latency" detail="ICMP round-trip time" value={telemetry?.probe.status === "success" ? telemetry.probe.latencyMs : null} />
        <MetricCard title="Packet loss" icon="packet" detail="Rolling ICMP packet loss" value={telemetry?.rollingStats.packetLossPercent ?? null} />
        <MetricCard title="Download" icon="download" detail="Physical Ethernet and Wi-Fi" value={telemetry?.downloadMbps ?? null} />
        <MetricCard title="Upload" icon="upload" detail="Physical Ethernet and Wi-Fi" value={telemetry?.uploadMbps ?? null} />
      </div>

      <div className="content-grid">
        <InterfacePanel
          interfaces={interfaces}
          isLoading={isLoading}
          error={error}
          onRefresh={onRefresh}
        />
        <QuickActions onNavigate={onNavigate} />
      </div>
      <footer className="dashboard-footer">
        <span><Icon name="signal" size={14} /> Interface state does not confirm internet reachability</span>
        <span>FluxNet dashboard <i /> Desktop utility</span>
      </footer>
    </>
  );
}

export function _UnusedLegacyComingSoon({ page }: { page: string }) {
  const active = navigation.find((item) => item.label === page);
  return (
    <section className="coming-soon">
      <div className="coming-icon"><Icon name={active?.icon ?? "dashboard"} size={25} /></div>
      <div className="eyebrow">FLUXNET WORKSPACE</div>
      <h1>{page}</h1>
      <p>This feature is not available in this phase. Network telemetry and tools will be connected in a future update.</p>
      <div className="coming-badge"><span /> NOT YET AVAILABLE</div>
    </section>
  );
}

function SettingsPage({
  settings,
  onSettingsChange,
  settingsLoaded,
  loadError,
  updaterConfigured,
  installedVersion,
  updateStatus,
  updateError,
  availableUpdate,
  updateDownloaded,
  downloadedBytes,
  updateContentLength,
  onCheckForUpdates,
  onDownloadUpdate,
  onInstallUpdate,
  onRestartApplication,
}: {
  settings: AppSettings;
  onSettingsChange: (settings: AppSettings) => void;
  settingsLoaded: boolean;
  loadError: string | null;
  updaterConfigured: boolean | null;
  installedVersion: string | null;
  updateStatus: UpdateStatus;
  updateError: string | null;
  availableUpdate: Update | null;
  updateDownloaded: boolean;
  downloadedBytes: number;
  updateContentLength: number | null;
  onCheckForUpdates: () => void;
  onDownloadUpdate: () => void;
  onInstallUpdate: () => void;
  onRestartApplication: () => void;
}) {
  const [downloadSettings, setDownloadSettings] = useState<DownloadSettings | null>(null);
  const [browserStatus, setBrowserStatus] = useState<BrowserBridgeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const updateStatusMessage = (() => {
    if (!isTauri()) return "Updates are available only in the FluxNet desktop application.";
    if (updaterConfigured === null) return "Checking updater configuration…";
    if (!updaterConfigured) return "Updater configuration is incomplete; a publicly reachable signed release endpoint is required.";
    switch (updateStatus) {
      case "unavailable": return "Update checks are unavailable.";
      case "idle": return "Not checked yet.";
      case "checking": return "Checking for updates…";
      case "up-to-date": return "FluxNet is already up to date.";
      case "available": return `Update available: ${availableUpdate?.version ?? "new version"}.`;
      case "downloading": return "Downloading update…";
      case "downloaded": return "Update downloaded. Ready to install.";
      case "installing": return "Installing update…";
      case "restart-required": return "Update installed. Restart FluxNet to finish.";
      case "failed": return "Update failed.";
    }
  })();
  const downloadPercent = updateContentLength && updateContentLength > 0
    ? Math.min(100, Math.round(downloadedBytes / updateContentLength * 100))
    : null;

  const [mediaTools, setMediaTools] = useState<MediaToolInfo[]>([]);
  const [toolPaths, setToolPaths] = useState<Record<string, string>>({
    "yt-dlp": settings.ytdlpToolPath ?? "",
    ffmpeg: settings.ffmpegToolPath ?? "",
    ffprobe: settings.ffprobeToolPath ?? "",
  });
  const [verifyingTool, setVerifyingTool] = useState<string | null>(null);
  const [autoToolSetupStarting, setAutoToolSetupStarting] = useState(false);
  const isAutoToolSetupRunning = autoToolSetupStarting
    || mediaTools.some((tool) => tool.status === "downloading");
  const hasUnreadyTools = mediaTools.some((tool) => tool.status !== "verified");

  const refreshMediaTools = useCallback(async () => {
    const tools = await invoke<MediaToolInfo[]>("get_media_tools_status");
    setMediaTools(tools);
    setToolPaths((current) => {
      const next = { ...current };
      for (const item of tools) {
        if (item.path) next[item.tool] = item.path;
      }
      return next;
    });
  }, []);

  const startAutoToolSetup = useCallback(async () => {
    if (!isTauri()) return;
    setAutoToolSetupStarting(true);
    setFeedback(null);
    try {
      await invoke<boolean>("trigger_media_tools_setup", { targetTrustedDirOnly: true });
      await refreshMediaTools();
    } catch (error) {
      setFeedback({
        kind: "error",
        message: `Could not start automatic tool setup: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setAutoToolSetupStarting(false);
    }
  }, [refreshMediaTools]);

  const refreshBrowserStatus = useCallback(async () => {
    try {
      setBrowserStatus(await invoke<BrowserBridgeStatus>("get_browser_bridge_status"));
      setFeedback({ kind: "success", message: "Browser host and handshake status refreshed." });
    } catch (error) {
      setFeedback({
        kind: "error",
        message: `Could not read browser connection status: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }, []);

  const verifyMediaTool = useCallback(async (tool: MediaToolInfo["tool"], candidatePath: string) => {
    setVerifyingTool(tool);
    setFeedback(null);
    try {
      const updated = await invoke<MediaToolInfo>("verify_media_tool", { tool, path: candidatePath });
      setMediaTools((current) => {
        const exists = current.some((item) => item.tool === tool);
        return exists
          ? current.map((item) => (item.tool === tool ? updated : item))
          : [...current, updated];
      });
      if (updated.path) {
        setToolPaths((current) => ({ ...current, [tool]: updated.path ?? "" }));
      }
      if (updated.status === "verified") {
        setFeedback({ kind: "success", message: `${tool} verified and installed into FluxNet's trusted tools directory.` });
      } else {
        setFeedback({ kind: "error", message: updated.message ?? `${tool} verification failed.` });
      }
    } catch (error) {
      setFeedback({
        kind: "error",
        message: `Could not verify ${tool}: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setVerifyingTool(null);
    }
  }, []);

  const browseMediaTool = useCallback(async (tool: MediaToolInfo["tool"]) => {
    try {
      const selected = await openDialog({
        multiple: false,
        title: `Select ${tool}.exe`,
        filters: [{ name: "Executable", extensions: ["exe"] }],
      });
      if (typeof selected === "string") {
        setToolPaths((current) => ({ ...current, [tool]: selected }));
        await verifyMediaTool(tool, selected);
      }
    } catch (error) {
      setFeedback({
        kind: "error",
        message: `Could not open file picker for ${tool}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }, [verifyMediaTool]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<BrowserBridgeStatus>("browser-bridge-status", (event) => {
      setBrowserStatus(event.payload);
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch((error: unknown) => {
      if (!disposed) {
        setFeedback({
          kind: "error",
          message: `Could not listen for browser connection changes: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    });
    void Promise.all([
      invoke<DownloadSettings>("get_download_settings"),
      invoke<BrowserBridgeStatus>("get_browser_bridge_status"),
      invoke<MediaToolInfo[]>("get_media_tools_status").catch(() => [] as MediaToolInfo[]),
    ]).then(([downloads, browser, tools]) => {
      if (disposed) return;
      setDownloadSettings(downloads);
      setBrowserStatus(browser);
      setMediaTools(tools);
      setToolPaths((current) => {
        const next = { ...current };
        for (const item of tools) {
          if (item.path) next[item.tool] = item.path;
        }
        return next;
      });
    }).catch((error: unknown) => {
      if (!disposed) {
        setFeedback({
          kind: "error",
          message: `Could not load Settings: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }).finally(() => {
      if (!disposed) setLoading(false);
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!hasUnreadyTools) return;
    let disposed = false;
    let lastPhase = "";
    const refresh = () => {
      void refreshMediaTools().catch((error: unknown) => {
        if (!disposed) {
          setFeedback({
            kind: "error",
            message: `Could not refresh media tool status: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      });
    };
    let unlisten: (() => void) | undefined;
    void listen<{ overallPhase: string }>("media-tools-setup-progress", (event) => {
      const phase = event.payload.overallPhase;
      if (phase !== lastPhase && ["downloading", "failed", "completed"].includes(phase)) {
        refresh();
      }
      lastPhase = phase;
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch((error: unknown) => {
      if (!disposed) {
        setFeedback({
          kind: "error",
          message: `Could not listen for media tool status changes: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    });
    const initialRefresh = window.setTimeout(refresh, 750);
    const interval = isAutoToolSetupRunning ? window.setInterval(refresh, 3000) : undefined;
    return () => {
      disposed = true;
      unlisten?.();
      window.clearTimeout(initialRefresh);
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [hasUnreadyTools, isAutoToolSetupRunning, refreshMediaTools]);

  const updateDownloadSettings = (patch: Partial<DownloadSettings>) => {
    setDownloadSettings((current) => current ? { ...current, ...patch } : current);
  };

  const selectDownloadFolder = async () => {
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: "Choose default download folder",
      });
      if (typeof selected === "string") {
        onSettingsChange({ ...settings, defaultDownloadDirectory: selected });
      }
    } catch (error) {
      setFeedback({
        kind: "error",
        message: `Could not open the folder picker: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };

  const applySettings = useCallback(async (
    nextSettings: AppSettings,
    nextDownloads: DownloadSettings,
  ) => {
    setSaving(true);
    setFeedback(null);
    try {
      await invoke("validate_app_settings", { value: nextSettings });
      await invoke("configure_download_limits", {
        maxConcurrent: nextDownloads.maxConcurrent,
        bandwidthLimitMbps: nextDownloads.bandwidthLimitMbps,
      });
      await invoke("configure_download_notification_preferences", {
        notifyOnComplete: nextDownloads.notifyOnComplete,
        notifyOnFailure: nextDownloads.notifyOnFailure,
      });
      await invoke("configure_quality_monitor_preferences", {
        intervalSeconds: nextSettings.networkIntervalSeconds,
        pingTimeoutMs: nextSettings.pingTimeoutMs,
      });
      await invoke("configure_quality_alerts", {
        enabled: nextSettings.networkAlertsEnabled,
        failureThreshold: nextSettings.networkAlertFailureThreshold,
        cooldownSeconds: nextSettings.networkAlertCooldownSeconds,
      });
      await invoke("save_app_settings", { value: nextSettings });
      onSettingsChange(nextSettings);
      setDownloadSettings(nextDownloads);
      setFeedback({ kind: "success", message: "Settings saved and applied." });
    } catch (error) {
      setFeedback({
        kind: "error",
        message: `Could not apply all Settings: ${error instanceof Error ? error.message : String(error)}. Review the values and retry; earlier sections may already have been applied.`,
      });
    } finally {
      setSaving(false);
    }
  }, [onSettingsChange]);

  const resetToDefaults = () => {
    if (!window.confirm("Reset all supported FluxNet preferences to their defaults? This changes startup behavior, automatic update checks, download limits and notifications, network monitoring preferences, and the download folder. Download history and other user data will be kept.")) return;
    const defaults = { ...DEFAULT_APP_SETTINGS };
    const downloadDefaults: DownloadSettings = {
      maxConcurrent: 2,
      bandwidthLimitMbps: 0,
      notifyOnComplete: false,
      notifyOnFailure: false,
    };
    void applySettings(defaults, downloadDefaults);
  };

  return (
    <div className="page settings-page">
      <header className="page-header">
        <div>
          <div className="eyebrow">FLUXNET PREFERENCES</div>
          <h1>Settings</h1>
          <p className="page-subtitle">Configure desktop behavior, updates, downloads, browser integration, and network alerts.</p>
        </div>
        <button
          className="test-connection-button"
          type="button"
          disabled={loading || saving || !settingsLoaded || Boolean(loadError) || !downloadSettings}
          onClick={() => downloadSettings && void applySettings(settings, downloadSettings)}
        >
          {saving ? "Applying…" : "Save & Apply"}
        </button>
      </header>

      {loadError && <div className="interface-error" role="alert">Could not load persisted Settings: {loadError}</div>}
      <section className="panel settings-section">
        <div className="panel-heading"><div><div className="eyebrow">DESKTOP</div><h2>General</h2></div></div>
        <div className="settings-grid">
          <label className="settings-choice">
            <span><strong>Launch FluxNet on Windows startup</strong><small>Registers FluxNet for the current Windows user.</small></span>
            <input type="checkbox" checked={settings.launchOnStartup} onChange={(event) => onSettingsChange({ ...settings, launchOnStartup: event.currentTarget.checked })} />
          </label>
          <label className="settings-choice">
            <span><strong>Minimize to system tray on close</strong><small>Keep FluxNet running in the notification area when the window is closed.</small></span>
            <input type="checkbox" checked={settings.minimizeToTray} onChange={(event) => onSettingsChange({ ...settings, minimizeToTray: event.currentTarget.checked })} />
          </label>
          <label className="settings-choice">
            <span><strong>Start minimized</strong><small>Applies on the next launch; FluxNet remains available from the tray.</small></span>
            <input type="checkbox" checked={settings.startMinimized} onChange={(event) => onSettingsChange({ ...settings, startMinimized: event.currentTarget.checked })} />
          </label>
          <div className="settings-field">
            <span>Theme</span>
            <CustomSelect
              value={settings.theme}
              ariaLabel="Theme"
              testId="settings-theme-select"
              options={[
                { value: "dark", label: "Dark" },
                { value: "light", label: "Light" },
                { value: "system", label: "System" },
              ]}
              onChange={(val) => {
                const nextTheme = val as AppSettings["theme"];
                const previousTheme = settings.theme;
                onSettingsChange({ ...settings, theme: nextTheme });
                void (async () => {
                  try {
                    const persisted = await invoke<AppSettings>("get_app_settings");
                    await invoke("save_app_settings", {
                      value: { ...persisted, theme: nextTheme },
                    });
                  } catch {
                    onSettingsChange({ ...settings, theme: previousTheme });
                  }
                })();
              }}
            />
          </div>
        </div>
      </section>

      <section className="panel settings-section">
        <div className="panel-heading"><div><div className="eyebrow">APPLICATION</div><h2>Updates</h2></div></div>
        <div className="settings-grid">
          <div className="settings-field">
            <span>Current installed version</span>
            <strong className="update-version-value">{installedVersion ? `v${installedVersion}` : "Unavailable"}</strong>
          </div>
          <label className="settings-choice">
            <span>
              <strong>Check for updates at startup</strong>
              <small>Checks once when FluxNet starts. Updates are never installed automatically.</small>
            </span>
            <input
              type="checkbox"
              checked={settings.autoCheckUpdates}
              disabled={!settingsLoaded || saving}
              onChange={(event) => onSettingsChange({ ...settings, autoCheckUpdates: event.currentTarget.checked })}
            />
          </label>
        </div>
        <div className="settings-status-list update-status-list">
          <div>
            <span>Update status</span>
            <strong className={updateStatus === "failed" || updaterConfigured !== true ? "is-disconnected" : "is-connected"} role="status">
              {updateStatusMessage}
            </strong>
          </div>
          {availableUpdate && (
            <div>
              <span>New version</span>
              <strong>{availableUpdate.version}</strong>
            </div>
          )}
        </div>
        {availableUpdate && (
          <div className="update-release-notes">
            <strong>Release notes</strong>
            <p>{availableUpdate.body?.trim() || "No release notes were provided."}</p>
          </div>
        )}
        {updateStatus === "downloading" && (
          <div className="update-download-progress">
            <div className="update-progress-label">
              <span>Downloaded {formatUpdateBytes(downloadedBytes)}</span>
              <span>{updateContentLength ? `${formatUpdateBytes(updateContentLength)} total` : "Preparing transfer"}</span>
            </div>
            <div
              className={`update-progress-track${downloadPercent === null ? " is-indeterminate" : ""}`}
              role="progressbar"
              aria-label="Update download progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={downloadPercent ?? undefined}
            >
              <span style={downloadPercent === null ? undefined : { width: `${downloadPercent}%` }} />
            </div>
          </div>
        )}
        {updateError && <div className="interface-error update-error" role="alert">{updateError}</div>}
        <div className="settings-browser-actions update-actions">
          <button
            className="secondary-button"
            type="button"
            disabled={updaterConfigured !== true || ["checking", "downloading", "downloaded", "installing", "restart-required"].includes(updateStatus)}
            onClick={onCheckForUpdates}
          >
            {updateStatus === "checking" ? "Checking…" : "Check for Updates"}
          </button>
          {availableUpdate && !["downloading", "installing", "restart-required"].includes(updateStatus) && (
            <button
              className="test-connection-button"
              type="button"
              disabled={updaterConfigured !== true}
              onClick={updateDownloaded ? onInstallUpdate : onDownloadUpdate}
            >
              {updateDownloaded
                ? "Install & Restart"
                : updateStatus === "failed"
                  ? "Retry Download & Install"
                  : "Download & Install"}
            </button>
          )}
          {updateStatus === "restart-required" && (
            <button className="test-connection-button" type="button" onClick={onRestartApplication}>
              Restart FluxNet
            </button>
          )}
        </div>
        <p className="settings-note">
          Updates are verified by Tauri’s signature check. The configured public verification key is retained, but update checks stay disabled until a signed release and its HTTPS metadata endpoint are publicly available; automatic checking is off by default.
        </p>
      </section>

      <section className="panel settings-section">
        <div className="panel-heading"><div><div className="eyebrow">FILE TRANSFERS</div><h2>Downloads</h2></div></div>
        {downloadSettings && (
          <div className="settings-grid">
            <div className="settings-field settings-folder-field">
              <span>Default download directory</span>
              <div className="settings-folder-row">
                <input readOnly value={settings.defaultDownloadDirectory ?? "Ask for a destination each time"} aria-label="Default download directory" />
                <button className="secondary-button" type="button" onClick={() => void selectDownloadFolder()}>Choose folder</button>
                {settings.defaultDownloadDirectory && <button className="secondary-button" type="button" onClick={() => onSettingsChange({ ...settings, defaultDownloadDirectory: null })}>Clear</button>}
              </div>
            </div>
            <div className="settings-field">
              <span>Maximum simultaneous downloads</span>
              <CustomSelect
                value={String(downloadSettings.maxConcurrent)}
                ariaLabel="Maximum simultaneous downloads"
                options={[1, 2, 3, 4].map((count) => ({ value: String(count), label: String(count) }))}
                onChange={(val) => updateDownloadSettings({ maxConcurrent: Number(val) })}
              />
            </div>
            <div className="settings-field">
              <span>Download speed limit</span>
              <CustomSelect
                value={String(downloadSettings.bandwidthLimitMbps)}
                ariaLabel="Download speed limit"
                options={[0, 0.25, 0.5, 1, 2, 5, 10].map((limit) => ({
                  value: String(limit),
                  label: limit === 0 ? "Unlimited" : `${limit} Mbps`,
                }))}
                onChange={(val) => updateDownloadSettings({ bandwidthLimitMbps: Number(val) })}
              />
            </div>
            <div className="settings-field">
              <span>Preferred quality</span>
              <CustomSelect
                value={settings.preferredQuality ?? "auto"}
                ariaLabel="Preferred quality"
                testId="settings-preferred-quality"
                groups={[
                  {
                    label: "",
                    options: [
                      { value: "auto", label: "Remember last choice", hint: "Highest ≤1080p until chosen" },
                      { value: "always-ask", label: "Always ask", hint: "Always default to highest ≤1080p" },
                    ],
                  },
                  {
                    label: "Video",
                    options: [1080, 720, 480, 360, 240, 144].map((h) => ({
                      value: String(h),
                      label: `Video — ${h}p`,
                    })),
                  },
                  {
                    label: "Audio",
                    options: [
                      { value: "mp3", label: "MP3", hint: "Plays everywhere" },
                      { value: "mp3-320", label: "MP3 320 kbps", hint: "Highest MP3 quality" },
                      { value: "audio-original", label: "Original audio", hint: "Exact source quality" },
                      { value: "flac", label: "FLAC", hint: "Lossless" },
                      { value: "wav", label: "WAV", hint: "For editing" },
                    ],
                  },
                ]}
                onChange={(val) => {
                  const nextQuality = val === "auto" ? null : val;
                  const previous = settings.preferredQuality ?? null;
                  onSettingsChange({ ...settings, preferredQuality: nextQuality });
                  void (async () => {
                    try {
                      const persisted = await invoke<AppSettings>("get_app_settings");
                      await invoke("save_app_settings", {
                        value: { ...persisted, preferredQuality: nextQuality },
                      });
                    } catch {
                      onSettingsChange({ ...settings, preferredQuality: previous });
                    }
                  })();
                }}
              />
            </div>
            <label className="settings-choice">
              <span>
                <strong>Sort downloads into folders</strong>
                <small>Place videos in Videos\ and audio in Music\ inside the default download folder. Explicit Browse or category paths always take priority.</small>
              </span>
              <input
                type="checkbox"
                data-testid="toggle-sort-folders"
                checked={settings.sortDownloadsIntoFolders ?? false}
                onChange={(event) => {
                  const enabled = event.currentTarget.checked;
                  const previous = settings.sortDownloadsIntoFolders ?? false;
                  onSettingsChange({ ...settings, sortDownloadsIntoFolders: enabled });
                  void (async () => {
                    try {
                      const persisted = await invoke<AppSettings>("get_app_settings");
                      await invoke("save_app_settings", {
                        value: { ...persisted, sortDownloadsIntoFolders: enabled },
                      });
                    } catch {
                      onSettingsChange({ ...settings, sortDownloadsIntoFolders: previous });
                    }
                  })();
                }}
              />
            </label>
            <label className="settings-choice">
              <span><strong>Download completed notifications</strong><small>Show a Windows notification after a download completes.</small></span>
              <input type="checkbox" checked={downloadSettings.notifyOnComplete} onChange={(event) => updateDownloadSettings({ notifyOnComplete: event.currentTarget.checked })} />
            </label>
            <label className="settings-choice">
              <span><strong>Download failed notifications</strong><small>Show a Windows notification when a download fails.</small></span>
              <input type="checkbox" checked={downloadSettings.notifyOnFailure} onChange={(event) => updateDownloadSettings({ notifyOnFailure: event.currentTarget.checked })} />
            </label>
            <label className="settings-choice">
              <span>
                <strong>Use browser login for downloads</strong>
                <small>Opt-in only. Sends only the clicked site&apos;s cookies for that single download to a temporary file deleted immediately after the job ends.</small>
              </span>
              <input
                type="checkbox"
                data-testid="toggle-browser-login"
                checked={settings.useBrowserLoginForDownloads ?? false}
                onChange={(event) => {
                  const enabled = event.currentTarget.checked;
                  const previous = settings.useBrowserLoginForDownloads ?? false;
                  onSettingsChange({ ...settings, useBrowserLoginForDownloads: enabled });
                  void (async () => {
                    try {
                      const persisted = await invoke<AppSettings>("get_app_settings");
                      await invoke("save_app_settings", {
                        value: { ...persisted, useBrowserLoginForDownloads: enabled },
                      });
                      setFeedback({
                        kind: "success",
                        message: enabled
                          ? "Browser login for downloads enabled and saved."
                          : "Browser login for downloads disabled and saved.",
                      });
                    } catch (error) {
                      onSettingsChange({ ...settings, useBrowserLoginForDownloads: previous });
                      setFeedback({
                        kind: "error",
                        message: `Could not save browser login setting: ${error instanceof Error ? error.message : String(error)}`,
                      });
                    }
                  })();
                }}
              />
            </label>
          </div>
        )}
      </section>

      <section className="panel settings-section">
        <div className="panel-heading settings-tools-heading">
          <div>
            <div className="eyebrow">MEDIA ENGINE COMPONENTS</div>
            <h2>Tools</h2>
          </div>
          <button
            className="test-connection-button"
            type="button"
            disabled={verifyingTool !== null || isAutoToolSetupRunning}
            onClick={() => void startAutoToolSetup()}
          >
            <Icon name="download" size={16} />
            {isAutoToolSetupRunning ? "Downloading…" : "Download automatically"}
          </button>
        </div>
        <div className="settings-grid">
          {(["yt-dlp", "ffmpeg", "ffprobe"] as const).map((toolName) => {
            const info = mediaTools.find((item) => item.tool === toolName);
            const status = info?.status ?? "missing";
            const statusLabel = status === "verified"
              ? "Ready"
              : status === "downloading"
                ? "Downloading…"
                : "Missing";
            return (
              <div key={toolName} className="settings-field settings-folder-field">
                <span>
                  {toolName} ·{" "}
                  <strong className={status === "verified" ? "is-connected" : status === "missing" || status === "invalid" ? "is-disconnected" : undefined}>
                    {verifyingTool === toolName ? "Verifying…" : statusLabel}
                  </strong>
                </span>
                <div className="settings-folder-row">
                  <input
                    value={toolPaths[toolName] ?? ""}
                    onChange={(event) => {
                      const val = event.currentTarget.value;
                      setToolPaths((current) => ({ ...current, [toolName]: val }));
                    }}
                    placeholder={`Select verified ${toolName}.exe`}
                    aria-label={`${toolName} executable path`}
                  />
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={verifyingTool !== null || isAutoToolSetupRunning}
                    onClick={() => void browseMediaTool(toolName)}
                  >
                    Browse
                  </button>
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={verifyingTool !== null || isAutoToolSetupRunning}
                    onClick={() => void verifyMediaTool(toolName, toolPaths[toolName] ?? "")}
                  >
                    Verify
                  </button>
                </div>
                {info && status !== "verified" && (
                  <small className="settings-note">
                    Download from {info.downloadUrl} · SHA-256: {info.expectedSha256}
                  </small>
                )}
              </div>
            );
          })}
        </div>
        <p className="settings-note">
          FluxNet verifies each binary’s exact file size and SHA-256 before moving it into its trusted tools directory. Unverified binaries are never executed. You can also use Browse and Verify above as a manual fallback.
        </p>
        <p className="settings-note">
          Third-party media components: <strong>yt-dlp 2026.10.26</strong> (The Unlicense; official standalone Windows release bundle includes Python and third-party notices — github.com/yt-dlp/yt-dlp) and <strong>FFmpeg / FFprobe 9.0.2</strong> (BtbN build, licensed under the GNU Lesser General Public License v3.0 — full license text installed alongside the binaries as <code>FFMPEG-LICENSE.txt</code>; see ffmpeg.org/legal.html).
        </p>
      </section>

      <section className="panel settings-section">
        <div className="panel-heading"><div><div className="eyebrow">CHROME / EDGE</div><h2>Browser integration</h2></div></div>
        <div className="settings-status-list">
          <div><span>Native Messaging host</span><strong className={browserStatus?.nativeHostStatus === "installed" ? "is-connected" : "is-disconnected"}>
            {browserStatus?.nativeHostStatus === "installed" ? `Installed for ${browserStatus.registeredBrowsers.join(" and ")}` : browserStatus?.nativeHostStatus === "unsupported" ? "Unsupported on this platform" : browserStatus?.nativeHostStatus === "notInstalled" ? "Not installed or invalid" : "Checking…"}
          </strong></div>
          <div><span>Extension connection</span><strong className={browserStatus?.connectionStatus === "connected" ? "is-connected" : "is-disconnected"}>
            {browserStatus?.connectionStatus === "connected"
              ? `Connected · authenticated ${browserStatus.lastHandshakeAtMs ? `${Math.max(0, Math.floor((Date.now() - browserStatus.lastHandshakeAtMs) / 1000))}s ago` : "recently"}`
              : browserStatus?.connectionStatus === "disconnected"
                ? "Disconnected · handshake failed or expired"
                : "Awaiting extension connection"}
          </strong></div>
        </div>
        <div className="settings-browser-actions">
          <button className="secondary-button" type="button" onClick={() => void refreshBrowserStatus()}>Refresh connection status</button>
        </div>
        <details className="settings-setup-details">
          <summary>Extension setup &amp; troubleshooting steps</summary>
          <ol className="video-setup-steps">
            <li>Build the native host with <code>cargo build --manifest-path src-tauri\Cargo.toml --release --bin fluxnet_native_host</code>.</li>
            <li>Load <code>browser-extension\</code> as an unpacked extension from <code>chrome://extensions</code> or <code>edge://extensions</code> with Developer mode enabled.</li>
            <li>Run <code>browser-extension\install-native-host.ps1 -HostExePath src-tauri\target\release\fluxnet_native_host.exe -Browser Both</code>.</li>
            <li>Keep FluxNet open; the extension connects automatically and retries when the app becomes available.</li>
          </ol>
          <p className="settings-note">
            Automatic video detection, player overlays, file-type filters, and domain exclusions are managed directly in the Chrome/Edge extension popup.
          </p>
        </details>
        <p className="settings-note">The extension connects automatically and retries when FluxNet becomes available; no pairing code is required. Refresh rereads the Windows host registration and recent authenticated extension handshake. “Connected” means a valid Native Messaging request was received within the last 150 seconds. Native Messaging itself is not a persistent connection. No cookies or authorization data are shared.</p>
      </section>

      <section className="panel settings-section">
        <div className="panel-heading"><div><div className="eyebrow">WINDOWS ICMP</div><h2>Network monitoring</h2></div></div>
        <div className="settings-grid">
          <div className="settings-field">
            <span>Monitoring interval</span>
            <CustomSelect
              value={String(settings.networkIntervalSeconds)}
              ariaLabel="Monitoring interval"
              options={[1, 2, 5].map((value) => ({ value: String(value), label: `${value} sec` }))}
              onChange={(val) => onSettingsChange({ ...settings, networkIntervalSeconds: Number(val) })}
            />
          </div>
          <label className="settings-field">
            <span>Ping timeout (milliseconds)</span>
            <input type="number" min={500} max={5000} step={500} value={settings.pingTimeoutMs} onChange={(event) => onSettingsChange({ ...settings, pingTimeoutMs: Number(event.currentTarget.value) })} />
          </label>
          <label className="settings-choice">
            <span><strong>Network alert notifications</strong><small>Alert after consecutive failed probes; packet loss remains part of quality statistics.</small></span>
            <input type="checkbox" checked={settings.networkAlertsEnabled} onChange={(event) => onSettingsChange({ ...settings, networkAlertsEnabled: event.currentTarget.checked })} />
          </label>
          <div className="settings-field">
            <span>Failed probes before alert</span>
            <CustomSelect
              value={String(settings.networkAlertFailureThreshold)}
              ariaLabel="Failed probes before alert"
              options={[2, 3, 5, 10].map((value) => ({ value: String(value), label: String(value) }))}
              onChange={(val) => onSettingsChange({ ...settings, networkAlertFailureThreshold: Number(val) })}
            />
          </div>
          <div className="settings-field">
            <span>Network alert cooldown</span>
            <CustomSelect
              value={String(settings.networkAlertCooldownSeconds)}
              ariaLabel="Network alert cooldown"
              options={[60, 300, 900].map((value) => ({ value: String(value), label: `${value / 60} min` }))}
              onChange={(val) => onSettingsChange({ ...settings, networkAlertCooldownSeconds: Number(val) })}
            />
          </div>
        </div>
        <p className="settings-note">Monitoring interval and ping timeout are applied to Network Monitoring probes. Packet loss is always measured from probe outcomes and cannot be disabled separately.</p>
      </section>

      <section className="panel settings-section">
        <div className="panel-heading"><div><div className="eyebrow">ALERTS</div><h2>Notifications</h2></div></div>
        <div className="settings-grid">
          <label className="settings-choice">
            <span><strong>Download completed</strong><small>Managed above with the download preferences.</small></span>
            <input type="checkbox" checked={downloadSettings?.notifyOnComplete ?? false} onChange={(event) => updateDownloadSettings({ notifyOnComplete: event.currentTarget.checked })} />
          </label>
          <label className="settings-choice">
            <span><strong>Download failed</strong><small>Managed above with the download preferences.</small></span>
            <input type="checkbox" checked={downloadSettings?.notifyOnFailure ?? false} onChange={(event) => updateDownloadSettings({ notifyOnFailure: event.currentTarget.checked })} />
          </label>
          <div className="settings-choice settings-readonly">
            <span><strong>Network alerts</strong><small>Uses the Network Monitoring failure threshold and cooldown above.</small></span>
            <span>{settings.networkAlertsEnabled ? "Enabled" : "Disabled"}</span>
          </div>
        </div>
      </section>

      {feedback && <div className={`download-feedback is-${feedback.kind}`} role={feedback.kind === "error" ? "alert" : "status"}>{feedback.message}</div>}
      <footer className="settings-footer">
        <button className="secondary-button" type="button" onClick={resetToDefaults} disabled={saving || loading || !settingsLoaded || Boolean(loadError) || !downloadSettings}>Reset to Defaults</button>
        <span>Settings are stored in FluxNet’s per-user configuration and download history files.</span>
      </footer>
    </div>
  );
}

function parseNetworkCounter(value: string | null): bigint | null {
  if (value === null) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function formatNetworkBytes(value: bigint | null): string {
  if (value === null) return "Unavailable";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let divisor = 1n;
  let unitIndex = 0;
  while (value >= divisor * 1024n && unitIndex < units.length - 1) {
    divisor *= 1024n;
    unitIndex += 1;
  }
  const whole = (value / divisor).toLocaleString();
  const fraction = unitIndex === 0 ? 0n : (value % divisor) * 100n / divisor;
  const decimal = fraction === 0n ? "" : `.${fraction.toString().padStart(2, "0").replace(/0+$/, "")}`;
  return `${whole}${decimal} ${units[unitIndex]}`;
}

function NetworkInterfacesPage({
  interfaces,
  isLoading,
  error,
  onRefresh,
}: {
  interfaces: NetworkInterface[] | null;
  isLoading: boolean;
  error: string | null;
  onRefresh: () => void;
}) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const adapterKey = (networkInterface: NetworkInterface) =>
    `${networkInterface.name}\u0000${networkInterface.adapterType ?? ""}`;

  const activeAdapter = interfaces?.find((networkInterface) => (
    adapterKey(networkInterface) === selectedKey
  )) ?? interfaces?.find((networkInterface) => networkInterface.operationalStatus === "Up")
    ?? interfaces?.[0] ?? null;
  const activeKey = activeAdapter ? adapterKey(activeAdapter) : null;

  return (
    <section className="network-page">
      <header className="page-header">
        <div>
          <div className="eyebrow">WINDOWS ADAPTER MONITOR</div>
          <h1>Network Interfaces</h1>
          <p className="page-subtitle">Live adapter details and system-reported traffic counters.</p>
        </div>
        <div className="network-page-actions">
          <span className="network-live"><i /> SHARED LIVE MONITOR</span>
          <button
            className="refresh-button"
            type="button"
            onClick={onRefresh}
            disabled={isLoading}
            aria-label="Refresh network interfaces"
          >
            <Icon name="refresh" size={14} />
            {isLoading ? "Refreshing" : "Refresh"}
          </button>
        </div>
      </header>

      {error && (
        <div className="interface-error" role="alert">
          <strong>Unable to read network interfaces</strong>
          <span>{error}</span>
        </div>
      )}
      {isLoading && interfaces === null && (
        <div className="interface-message">Reading Windows network adapters…</div>
      )}
      {interfaces?.length === 0 && !error && (
        <div className="interface-message">
          <strong>No network interfaces found</strong>
          <span>Windows did not return any network adapters for this device.</span>
        </div>
      )}
      {activeAdapter && (
        <div className="network-page-layout">
          <div className="network-adapter-list panel">
            <div className="panel-heading">
              <div>
                <div className="eyebrow">DETECTED HARDWARE</div>
                <h2>Adapters <span className="network-count">{interfaces?.length ?? 0}</span></h2>
              </div>
            </div>
            <div className="network-adapter-items">
              {interfaces?.map((networkInterface) => {
                const key = adapterKey(networkInterface);
                const isSelected = key === activeKey;
                const isUp = networkInterface.operationalStatus === "Up";
                return (
                  <button
                    className={`network-adapter-item${isSelected ? " is-selected" : ""}`}
                    key={key}
                    type="button"
                    onClick={() => setSelectedKey(key)}
                    aria-pressed={isSelected}
                  >
                    <span className={`network-adapter-icon is-${networkInterface.category.toLowerCase()}`}>
                      <Icon name="interfaces" size={19} />
                    </span>
                    <span className="network-adapter-label">
                      <strong>{networkInterface.name}</strong>
                      <small>{networkInterface.category}{networkInterface.isVirtual ? " · Virtual" : ""}</small>
                    </span>
                    <span className={`network-status-dot${isUp ? " is-up" : ""}`} title={networkInterface.operationalStatus} />
                  </button>
                );
              })}
            </div>
          </div>

          <article className="network-adapter-detail panel">
            <div className="network-detail-heading">
              <div className="network-detail-title">
                <span className={`network-adapter-icon is-${activeAdapter.category.toLowerCase()}`}>
                  <Icon name="interfaces" size={21} />
                </span>
                <div>
                  <div className="eyebrow">ACTIVE ADAPTER DETAIL</div>
                  <h2>{activeAdapter.name}</h2>
                  <p>{activeAdapter.description ?? activeAdapter.adapterType ?? "Adapter description unavailable"}</p>
                </div>
              </div>
              <span className={`interface-status${activeAdapter.operationalStatus === "Up" ? " is-up" : ""}`}>
                <i />{activeAdapter.operationalStatus}
              </span>
            </div>

            {activeAdapter.dataWarning && (
              <div className="network-warning" role="status">{activeAdapter.dataWarning}</div>
            )}
            {activeAdapter.wifiError && (
              <div className="network-warning" role="status">{activeAdapter.wifiError}</div>
            )}

            <div className="network-throughput">
              <div className="network-throughput-card">
                <span><Icon name="download" size={16} /> DOWNLOAD</span>
                <strong>{activeAdapter.downloadMbps !== null ? activeAdapter.downloadMbps.toFixed(2) : "—"} <small>Mbps</small></strong>
              </div>
              <div className="network-throughput-card is-upload">
                <span><Icon name="upload" size={16} /> UPLOAD</span>
                <strong>{activeAdapter.uploadMbps !== null ? activeAdapter.uploadMbps.toFixed(2) : "—"} <small>Mbps</small></strong>
              </div>
            </div>

            <div className="network-total-traffic">
              <div><span>Total received</span><strong>{formatNetworkBytes(parseNetworkCounter(activeAdapter.bytesReceived))}</strong></div>
              <div><span>Total sent</span><strong>{formatNetworkBytes(parseNetworkCounter(activeAdapter.bytesSent))}</strong></div>
              <div><span>Link speed</span><strong>{activeAdapter.linkSpeedMbps !== null ? `${activeAdapter.linkSpeedMbps.toFixed(0)} Mbps` : "Unavailable"}</strong></div>
            </div>

            {activeAdapter.category === "Wi-Fi" && (
              <div className="network-wifi-details">
                <div className="network-section-title">WI-FI CONNECTION</div>
                <div className="network-facts-grid">
                  <InterfaceDetail label="Network name (SSID)" value={activeAdapter.wifiSsid} />
                  <InterfaceDetail
                    label="Signal quality"
                    value={activeAdapter.wifiSignalQuality !== null
                      ? `${activeAdapter.wifiSignalQuality}%`
                      : null}
                  />
                  <InterfaceDetail
                    label="Frequency"
                    value={activeAdapter.wifiFrequencyMhz !== null
                      ? `${(activeAdapter.wifiFrequencyMhz / 1000).toFixed(3)} GHz`
                      : null}
                  />
                  <InterfaceDetail
                    label="Receive / transmit link"
                    value={activeAdapter.wifiReceiveMbps !== null && activeAdapter.wifiTransmitMbps !== null
                      ? `${activeAdapter.wifiReceiveMbps.toFixed(1)} / ${activeAdapter.wifiTransmitMbps.toFixed(1)} Mbps`
                      : null}
                  />
                </div>
              </div>
            )}

            <div className="network-wifi-details">
              <div className="network-section-title">ADDRESSING & ROUTING</div>
              <div className="network-facts-grid">
                <InterfaceDetail label="MAC address" value={activeAdapter.macAddress} />
                <InterfaceDetail label="IPv4" value={activeAdapter.ipv4Addresses.join(", ") || null} isLinkLocal={activeAdapter.ipv4IsLinkLocal} />
                <InterfaceDetail label="IPv6" value={activeAdapter.ipv6Addresses.join(", ") || null} />
                <InterfaceDetail label="Default gateway(s)" value={activeAdapter.gatewayAddresses.join(", ") || null} />
                <InterfaceDetail label="DNS servers" value={activeAdapter.dnsServers.join(", ") || null} />
                <InterfaceDetail label="Interface type" value={activeAdapter.adapterType} />
              </div>
            </div>
          </article>
        </div>
      )}
      <p className="network-data-note">
        Adapter counters and link details are read from Windows. Wi-Fi frequency and connection rates are shown only when the WLAN API reports them; fields unavailable from the active driver are marked unavailable.
      </p>
    </section>
  );
}

function QualityLatencyChart({ probes }: { probes: QualityProbe[] }) {
  const width = 760;
  const height = 190;
  const padding = 24;
  const successfulLatencies = probes.flatMap((probe) => (
    probe.status === "success" && probe.latencyMs !== null ? [probe.latencyMs] : []
  ));
  const maxLatency = Math.max(10, ...successfulLatencies) * 1.15;
  const x = (index: number) => padding
    + (index / Math.max(1, probes.length - 1)) * (width - padding * 2);
  const y = (latency: number) => height - padding
    - (latency / maxLatency) * (height - padding * 2);
  const paths: string[] = [];
  let segment: string[] = [];

  probes.forEach((probe, index) => {
    if (probe.status !== "success" || probe.latencyMs === null) {
      if (segment.length > 0) paths.push(segment.join(" "));
      segment = [];
      return;
    }
    segment.push(`${segment.length === 0 ? "M" : "L"} ${x(index).toFixed(1)} ${y(probe.latencyMs).toFixed(1)}`);
  });
  if (segment.length > 0) paths.push(segment.join(" "));

  return (
    <div className="quality-chart">
      {probes.length === 0 ? (
        <div className="quality-chart-empty">Latency history will appear after the first real probe.</div>
      ) : (
        <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Latency history chart in milliseconds">
          {[0, 1, 2, 3].map((step) => {
            const gridY = padding + (step / 3) * (height - padding * 2);
            const labelValue = maxLatency * (1 - step / 3);
            return (
              <g key={step}>
                <line x1={padding} y1={gridY} x2={width - padding} y2={gridY} />
                <text x={padding - 5} y={gridY - 4} textAnchor="end">{labelValue.toFixed(0)}</text>
              </g>
            );
          })}
          {paths.map((path, index) => <path className="quality-chart-line" d={path} key={index} />)}
          {probes.map((probe, index) => probe.status === "success" && probe.latencyMs !== null ? (
            <circle
              className="quality-chart-point"
              cx={x(index)}
              cy={y(probe.latencyMs)}
              r="2.8"
              key={`${probe.timestampMs}-${index}`}
            >
              <title>{`${new Date(probe.timestampMs).toLocaleTimeString()} · ${probe.latencyMs.toFixed(1)} ms`}</title>
            </circle>
          ) : (
            <circle
              className="quality-chart-failure"
              cx={x(index)}
              cy={height - padding}
              r="2.8"
              key={`${probe.timestampMs}-${index}`}
            >
              <title>{`${new Date(probe.timestampMs).toLocaleTimeString()} · ${probe.status}`}</title>
            </circle>
          ))}
          <text x={padding} y={height - 4}>Oldest</text>
          <text x={width - padding} y={height - 4} textAnchor="end">Latest</text>
        </svg>
      )}
      <div className="quality-chart-axis">Latency (ms) · gaps indicate failed probes</div>
    </div>
  );
}

function NetworkQualityPage({
  onAppSettingsChange,
  speedTestPanel,
}: {
  onAppSettingsChange: (settings: AppSettings) => void;
  speedTestPanel?: ReactNode;
}) {
  const [target, setTarget] = useState("1.1.1.1");
  const [intervalSeconds, setIntervalSeconds] = useState(1);
  const [probes, setProbes] = useState<QualityProbe[]>([]);
  const [stats, setStats] = useState<QualityStats>({
    samples: 0,
    packetLossPercent: null,
    minLatencyMs: null,
    averageLatencyMs: null,
    maxLatencyMs: null,
  });
  const [isRunning, setIsRunning] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [status, setStatus] = useState<"idle" | "running" | "stopped" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [latestProbe, setLatestProbe] = useState<QualityProbe | null>(null);
  const [qualityRating, setQualityRating] = useState<QualityMonitorUpdate["qualityRating"]>({
    level: "noData",
    explanation: "No probe outcomes are available yet.",
  });
  const [exportFeedback, setExportFeedback] = useState<{
    status: "success" | "cancelled" | "error";
    message: string;
  } | null>(null);
  const [alertSettings, setAlertSettings] = useState<QualityAlertSettings>({
    enabled: false,
    failureThreshold: 3,
    cooldownSeconds: 300,
  });
  const [alertSettingsLoaded, setAlertSettingsLoaded] = useState(false);
  const isMounted = useRef(false);
  const runningRef = useRef(false);

  useEffect(() => {
    isMounted.current = true;
    let unlistenProbe: (() => void) | undefined;
    let unlistenStatus: (() => void) | undefined;

    void Promise.all([
      listen<QualityMonitorUpdate>("quality-monitor-probe", (event) => {
        const { probe, rollingStats } = event.payload;
        setLatestProbe(probe);
        setStats(rollingStats);
        setQualityRating(event.payload.qualityRating);
        setProbes((current) => [...current.filter((item) => item.timestampMs !== probe.timestampMs), probe].slice(-300));
      }),
      listen<QualityMonitorStatus>("quality-monitor-status", (event) => {
        runningRef.current = false;
        setIsRunning(false);
        setIsStopping(false);
        if (event.payload.status === "error") {
          setStatus("error");
          setError(event.payload.message ?? "Monitoring stopped because a network error occurred.");
        } else {
          setStatus("stopped");
          if (event.payload.message) setError(event.payload.message);
        }
      }),
    ]).then(async ([probeListener, statusListener]) => {
      if (isMounted.current) {
        unlistenProbe = probeListener;
        unlistenStatus = statusListener;
      } else {
        probeListener();
        statusListener();
        return;
      }

      const snapshot = await invoke<QualityMonitorSnapshot>("get_quality_monitor_snapshot");
      if (!isMounted.current) return;
      setTarget(snapshot.target);
      setIntervalSeconds(snapshot.intervalSeconds);
      setAlertSettings(snapshot.alertSettings);
      setAlertSettingsLoaded(true);
      setProbes((current) => {
        const merged = new Map<number, QualityProbe>();
        [...snapshot.history, ...current].forEach((probe) => merged.set(probe.timestampMs, probe));
        return [...merged.values()].sort((a, b) => a.timestampMs - b.timestampMs).slice(-300);
      });
      setStats(snapshot.rollingStats);
      setQualityRating(snapshot.qualityRating);
      const latest = snapshot.history[snapshot.history.length - 1] ?? null;
      setLatestProbe(latest);
      runningRef.current = snapshot.running;
      setIsRunning(snapshot.running);
      setStatus(snapshot.running ? "running" : snapshot.history.length > 0 ? "stopped" : "idle");
    }).catch((listenerError: unknown) => {
      if (isMounted.current) {
        setError(`Could not restore Network Monitoring state: ${listenerError instanceof Error ? listenerError.message : String(listenerError)}`);
      }
    });

    return () => {
      isMounted.current = false;
      unlistenProbe?.();
      unlistenStatus?.();
    };
  }, []);

  useEffect(() => {
    if (!alertSettingsLoaded) return;
    void invoke<AppSettings>("get_app_settings")
      .then(async (current) => {
        const changed =
          current.networkAlertsEnabled !== alertSettings.enabled
          || current.networkAlertFailureThreshold !== alertSettings.failureThreshold
          || current.networkAlertCooldownSeconds !== alertSettings.cooldownSeconds;
        if (!changed) return;
        const updated = {
          ...current,
          networkAlertsEnabled: alertSettings.enabled,
          networkAlertFailureThreshold: alertSettings.failureThreshold,
          networkAlertCooldownSeconds: alertSettings.cooldownSeconds,
        };
        await invoke("save_app_settings", { value: updated });
        onAppSettingsChange(updated);
      })
      .then(() => invoke("configure_quality_alerts", alertSettings))
      .catch((configurationError: unknown) => {
        setError(`Could not configure and persist Network Monitoring alerts: ${configurationError instanceof Error ? configurationError.message : String(configurationError)}`);
      });
  }, [alertSettings, alertSettingsLoaded, onAppSettingsChange]);

  const startMonitoring = async () => {
    if (runningRef.current) return;
    setError(null);
    setProbes([]);
    setStats({
      samples: 0,
      packetLossPercent: null,
      minLatencyMs: null,
      averageLatencyMs: null,
      maxLatencyMs: null,
    });
    setLatestProbe(null);
    setQualityRating({
      level: "noData",
      explanation: "No probe outcomes are available yet.",
    });
    setExportFeedback(null);
    setIsStopping(false);
    setStatus("running");
    setIsRunning(true);
    runningRef.current = true;
    try {
      await invoke("start_quality_monitor", { hostname: target, intervalSeconds });
      if (!isMounted.current) {
        await invoke("stop_quality_monitor");
      }
    } catch (startError) {
      runningRef.current = false;
      if (isMounted.current) {
        setIsRunning(false);
        setStatus("error");
        setError(startError instanceof Error ? startError.message : String(startError));
      }
    }
  };

  const persistMonitorOptions = async (hostname: string, interval: number) => {
    try {
      await invoke("configure_quality_monitor_options", {
        hostname,
        intervalSeconds: interval,
      });
    } catch (optionsError) {
      setError(optionsError instanceof Error ? optionsError.message : String(optionsError));
    }
  };

  const stopMonitoring = async () => {
    setIsStopping(true);
    try {
      await invoke("stop_quality_monitor");
      runningRef.current = false;
      setIsRunning(false);
      setIsStopping(false);
      setStatus("stopped");
    } catch (stopError) {
      setIsStopping(false);
      setError(stopError instanceof Error ? stopError.message : String(stopError));
    }
  };

  const clearHistory = async () => {
    try {
      await invoke("clear_quality_monitor_history");
      setProbes([]);
      setStats({
        samples: 0,
        packetLossPercent: null,
        minLatencyMs: null,
        averageLatencyMs: null,
        maxLatencyMs: null,
      });
      setLatestProbe(null);
      setQualityRating({
        level: "noData",
        explanation: "No probe outcomes are available yet.",
      });
      setError(null);
      setExportFeedback(null);
    } catch (clearError) {
      setError(clearError instanceof Error ? clearError.message : String(clearError));
    }
  };

  const exportHistory = async () => {
    setExportFeedback(null);
    if (probes.length === 0) {
      setExportFeedback({
        status: "error",
        message: "There are no recorded probes to export.",
      });
      return;
    }

    try {
      const path = await save({
        defaultPath: `fluxnet-network-quality-${new Date().toISOString().replace(/:/g, "-")}.csv`,
        filters: [{ name: "CSV file", extensions: ["csv"] }],
      });
      if (!path) {
        setExportFeedback({ status: "cancelled", message: "CSV export was cancelled." });
        return;
      }
      const exportedCount = await invoke<number>("export_quality_monitor_history", { path });
      setExportFeedback({
        status: "success",
        message: `Exported ${exportedCount} retained probe ${exportedCount === 1 ? "record" : "records"}.`,
      });
    } catch (exportError) {
      setExportFeedback({
        status: "error",
        message: exportError instanceof Error ? exportError.message : String(exportError),
      });
    }
  };

  const connectionStatus = isRunning
    ? isStopping
      ? "Stopping…"
      : latestProbe?.status === "success"
        ? "Connected"
        : latestProbe
          ? latestProbe.status === "timeout" ? "Timed out" : "Unreachable"
          : "Monitoring"
    : status === "stopped"
      ? "Stopped"
      : status === "error"
        ? "Error"
        : latestProbe?.status === "success"
          ? "Connected"
          : latestProbe
            ? latestProbe.status === "timeout" ? "Timed out" : "Unreachable"
            : "Waiting for samples";
  const qualityStatusClass = status === "error"
    ? "error"
    : isRunning && latestProbe && latestProbe.status !== "success"
      ? "warning"
      : isRunning
        ? "running"
        : "idle";
  const value = (latency: number | null) => latency === null ? "—" : `${latency.toFixed(1)} ms`;
  const recentProbes = [...probes].reverse().slice(0, 20);

  return (
    <div className="quality-page">
      <header className="page-header">
        <div>
          <div className="eyebrow">NETWORK TOOLS</div>
          <h1>Network Monitoring</h1>
          <p className="page-subtitle">Track real ICMP latency and packet loss over time.</p>
        </div>
        <div className="header-meta">
          <div className={`live-indicator${isRunning ? "" : " is-idle"}`}><span /> {isRunning ? "LIVE MONITORING" : "ON-DEMAND MONITOR"}</div>
          <div className="updated-label">ICMP reachability · not throughput</div>
        </div>
      </header>

      <section className="panel quality-panel">
        <div className="panel-heading">
          <div>
            <div className="eyebrow">MONITORING TARGET</div>
            <h2>Connection status</h2>
          </div>
          <span className={`quality-status quality-status-${qualityStatusClass}`}>
            <i /> {connectionStatus}
          </span>
        </div>
        <p className="diagnostic-description">
          Each sample is a real Windows ICMP echo probe. Packet loss and latency statistics use the latest 60 probe outcomes; the chart and log retain up to 300 probes.
        </p>
        <div className={`quality-rating quality-rating-${qualityRating.level}`} aria-live="polite">
          <span className="quality-rating-label">CONNECTION QUALITY</span>
          <strong>{qualityRating.level === "noData" ? "No data" : qualityRating.level === "disconnected" ? "Disconnected" : qualityRating.level[0].toUpperCase() + qualityRating.level.slice(1)}</strong>
          <p>{qualityRating.explanation}</p>
        </div>
        <form
          className="quality-controls"
          onSubmit={(event) => {
            event.preventDefault();
            void startMonitoring();
          }}
        >
          <label>
            Target hostname or IP
            <input
              value={target}
              maxLength={253}
              onChange={(event) => setTarget(event.currentTarget.value)}
              onBlur={() => void persistMonitorOptions(target, intervalSeconds)}
            />
          </label>
          <label>
            Probe interval
            <CustomSelect
              value={String(intervalSeconds)}
              ariaLabel="Probe interval"
              options={[
                { value: "1", label: "1 second" },
                { value: "2", label: "2 seconds" },
                { value: "5", label: "5 seconds" },
              ]}
              onChange={(val) => {
                const nextInterval = Number(val);
                setIntervalSeconds(nextInterval);
                void persistMonitorOptions(target, nextInterval);
              }}
            />
          </label>
          <div className="quality-actions">
            {!isRunning ? (
              <button className="test-connection-button" type="submit" disabled={!target.trim()}>
                <Icon name="monitor" size={16} /> Start Monitoring
              </button>
            ) : (
              <button className="speed-stop-button" type="button" onClick={() => void stopMonitoring()} disabled={isStopping}>
                {isStopping ? "Stopping…" : "Stop Monitoring"}
              </button>
            )}
            <button className="refresh-button" type="button" onClick={() => void clearHistory()} disabled={probes.length === 0}>
              Clear history
            </button>
            <button className="refresh-button quality-export-button" type="button" onClick={() => void exportHistory()}>
              <Icon name="download" size={14} /> Export CSV
            </button>
          </div>
        </form>
        <div className="quality-alert-settings">
          <label className="quality-alert-toggle">
            <input
              type="checkbox"
              checked={alertSettings.enabled}
              disabled={!alertSettingsLoaded}
              onChange={(event) => setAlertSettings((current) => ({ ...current, enabled: event.currentTarget.checked }))}
            />
            <span>Notify me about sustained connection problems</span>
          </label>
          <label>
            Consecutive failed probes
            <CustomSelect
              value={String(alertSettings.failureThreshold)}
              ariaLabel="Consecutive failed probes"
              disabled={!alertSettingsLoaded}
              options={[
                { value: "2", label: "2 probes" },
                { value: "3", label: "3 probes" },
                { value: "5", label: "5 probes" },
                { value: "10", label: "10 probes" },
              ]}
              onChange={(val) => setAlertSettings((current) => ({ ...current, failureThreshold: Number(val) }))}
            />
          </label>
          <label>
            Notification cooldown
            <CustomSelect
              value={String(alertSettings.cooldownSeconds)}
              ariaLabel="Notification cooldown"
              disabled={!alertSettingsLoaded}
              options={[
                { value: "60", label: "1 minute" },
                { value: "300", label: "5 minutes" },
                { value: "900", label: "15 minutes" },
              ]}
              onChange={(val) => setAlertSettings((current) => ({ ...current, cooldownSeconds: Number(val) }))}
            />
          </label>
          <p>Notifications are sent only after the selected consecutive failures, then limited by the cooldown. Windows notification settings can also suppress alerts.</p>
        </div>
        {exportFeedback && (
          <div className={`quality-export-feedback is-${exportFeedback.status}`} role={exportFeedback.status === "error" ? "alert" : "status"}>
            {exportFeedback.message}
          </div>
        )}

        {isRunning && (
          <div className="diagnostic-message is-pending" role="status" aria-live="polite">
            {isStopping
              ? "Waiting for the current ICMP probe to finish or time out before stopping."
              : `Monitoring ${target}. Next probe starts ${intervalSeconds} second${intervalSeconds === 1 ? "" : "s"} after the previous probe completes.`}
          </div>
        )}
        {error && (
          <div className="diagnostic-message is-error" role="alert">
            <strong>{latestProbe?.status === "timeout" || latestProbe?.status === "unreachable" ? "Target cannot be reached" : "Monitoring error"}</strong>
            <span>{error}</span>
          </div>
        )}
        {!error && latestProbe && latestProbe.status !== "success" && (
          <div className="diagnostic-message is-error" role="alert">
            <strong>Target cannot be reached</strong>
            <span>{latestProbe.detail ?? `Latest probe status: ${latestProbe.status}.`}</span>
          </div>
        )}

        <div className="quality-metrics">
          <DiagnosticStat label="Current latency" value={latestProbe?.status === "success" ? value(latestProbe.latencyMs) : "—"} />
          <DiagnosticStat label="Packet loss · last 60" value={stats.packetLossPercent === null ? "—" : `${stats.packetLossPercent.toFixed(1)}%`} />
          <DiagnosticStat label="Minimum · last 60" value={value(stats.minLatencyMs)} />
          <DiagnosticStat label="Average · last 60" value={value(stats.averageLatencyMs)} />
          <DiagnosticStat label="Maximum · last 60" value={value(stats.maxLatencyMs)} />
        </div>
        {stats.samples === 0 && <p className="quality-no-samples">No real probe measurements yet.</p>}
      </section>

      <section className="panel quality-panel">
        <div className="panel-heading">
          <div>
            <div className="eyebrow">LIVE HISTORY · LAST {probes.length} / 300</div>
            <h2>Latency chart</h2>
          </div>
        </div>
        <QualityLatencyChart probes={probes} />
      </section>

      <section className="panel quality-panel quality-history-panel">
        <div className="panel-heading">
          <div>
            <div className="eyebrow">RECENT SAMPLES</div>
            <h2>Probe history</h2>
          </div>
          <span className="diagnostic-probe-note">Latest 20 shown</span>
        </div>
        {recentProbes.length === 0 ? (
          <div className="quality-chart-empty">Probe records will appear here with their actual timestamps.</div>
        ) : (
          <div className="quality-history-list">
            {recentProbes.map((probe) => (
              <div className={`quality-history-row is-${probe.status}`} key={probe.timestampMs}>
                <time dateTime={new Date(probe.timestampMs).toISOString()}>{new Date(probe.timestampMs).toLocaleString()}</time>
                <span>{probe.status === "success" ? `${probe.latencyMs?.toFixed(1)} ms` : probe.status}</span>
                <small>{probe.detail ?? "ICMP echo reply received"}</small>
              </div>
            ))}
          </div>
        )}
      </section>
      <LiveConnectionsPanel />
      {speedTestPanel}
      <p className="quality-caveat">
        Quality ratings are configurable heuristics based on the latest 60 outcomes (average successful-probe latency and packet loss), not universal internet-quality standards. ICMP results can be affected by filtering and the selected target; they are not download/upload speeds and do not verify BDIX status.
      </p>
    </div>
  );
}

function BdixAnalysisPage({
  target,
  onTargetChange,
  probeCount,
  onProbeCountChange,
  timeoutMs,
  onTimeoutChange,
  result,
  isRunning,
  error,
  wasStopped,
  onStart,
  onStop,
  onClear,
  servers,
  onServersChange,
  storageError,
  onStorageError,
}: {
  target: string;
  onTargetChange: (target: string) => void;
  probeCount: number;
  onProbeCountChange: (count: number) => void;
  timeoutMs: number;
  onTimeoutChange: (timeoutMs: number) => void;
  result: BdixAnalysisResult | null;
  isRunning: boolean;
  error: string | null;
  wasStopped: boolean;
  onStart: () => void;
  onStop: () => void;
  onClear: () => void;
  servers: SavedBdixServer[];
  onServersChange: (servers: SavedBdixServer[]) => void;
  storageError: string | null;
  onStorageError: (error: string | null) => void;
}) {
  const [newServerName, setNewServerName] = useState("");
  const [newServerTarget, setNewServerTarget] = useState("");

  const addServer = () => {
    if (!newServerName.trim() || !newServerTarget.trim()) return;
    onServersChange([
      ...servers,
      {
        id: crypto.randomUUID(),
        name: newServerName.trim(),
        target: newServerTarget.trim(),
        verificationSource: "",
        verificationNotes: "",
        verified: false,
      },
    ]);
    onStorageError(null);
    setNewServerName("");
    setNewServerTarget("");
  };

  const updateServer = (id: string, updates: Partial<SavedBdixServer>) => {
    onStorageError(null);
    onServersChange(servers.map((server) =>
      server.id === id ? { ...server, ...updates } : server,
    ));
  };

  const verificationLabel = result?.status === "success"
    ? "All ICMP probes received replies"
    : result?.status === "partial"
      ? "Partial ICMP response"
    : result?.status === "timeout"
      ? "Probe timeout"
      : result?.status === "dnsResolutionFailed"
        ? "DNS resolution failed"
        : result?.status === "noAddress"
          ? "No addresses found"
          : result?.status === "unreachable"
            ? "Destination unreachable"
            : null;

  return (
    <div className="bdix-page">
      <header className="page-header">
        <div>
          <div className="eyebrow">NETWORK TOOLS</div>
          <h1>BDIX Analysis</h1>
          <p className="page-subtitle">Measure DNS resolution and ICMP reachability for targets you supply.</p>
        </div>
        <div className="header-meta">
          <div className="live-indicator"><span /> ON-DEMAND ANALYSIS</div>
          <div className="updated-label">ICMP is not a speed test</div>
        </div>
      </header>

      <section className="panel bdix-panel">
        <div className="panel-heading">
          <div>
            <div className="eyebrow">TARGET DIAGNOSTICS</div>
            <h2>Analyze a server</h2>
          </div>
          <span className="diagnostic-probe-note">{probeCount} ICMP probes · {timeoutMs} ms each</span>
        </div>
        <p className="diagnostic-description">
          BDIX status cannot be determined from a hostname, IP address, latency, or ping alone. Use a server supplied by your ISP or another trusted source and verify its BDIX status separately.
        </p>
        <form
          className="bdix-form"
          onSubmit={(event) => {
            event.preventDefault();
            onStart();
          }}
        >
          <label className="diagnostic-input-label" htmlFor="bdix-target">Hostname or IP address</label>
          <input
            id="bdix-target"
            className="bdix-target-input"
            value={target}
            maxLength={253}
            autoComplete="url"
            placeholder="Enter a server supplied by your ISP"
            disabled={isRunning}
            onChange={(event) => onTargetChange(event.currentTarget.value)}
          />
          <div className="bdix-options">
            <label>
              Probe count
              <CustomSelect
                value={String(probeCount)}
                ariaLabel="Probe count"
                disabled={isRunning}
                options={[
                  { value: "4", label: "4 probes" },
                  { value: "6", label: "6 probes" },
                  { value: "10", label: "10 probes" },
                ]}
                onChange={(val) => onProbeCountChange(Number(val))}
              />
            </label>
            <label>
              Timeout per probe
              <CustomSelect
                value={String(timeoutMs)}
                ariaLabel="Timeout per probe"
                disabled={isRunning}
                options={[
                  { value: "1000", label: "1 second" },
                  { value: "1500", label: "1.5 seconds" },
                  { value: "3000", label: "3 seconds" },
                  { value: "5000", label: "5 seconds" },
                ]}
                onChange={(val) => onTimeoutChange(Number(val))}
              />
            </label>
            <div className="bdix-actions">
              {!isRunning ? (
                <button className="test-connection-button" type="submit" disabled={!target.trim()}>
                  <Icon name="analysis" size={16} /> Start Analysis
                </button>
              ) : (
                <button className="speed-stop-button" type="button" onClick={onStop}>Stop</button>
              )}
              <button className="refresh-button" type="button" onClick={onStart} disabled={isRunning || !target.trim()}>
                <Icon name="refresh" size={14} /> Refresh
              </button>
              <button className="refresh-button" type="button" onClick={onClear} disabled={isRunning}>
                Clear results
              </button>
            </div>
          </div>
        </form>

        {isRunning && (
          <div className="diagnostic-message is-pending" role="status" aria-live="polite">
            Resolving DNS and running real ICMP probes. You can stop the analysis; each active probe is bounded by its timeout.
          </div>
        )}
        {error && !isRunning && (
          <div className="diagnostic-message is-error" role="alert">
            <strong>Analysis could not run</strong>
            <span>{error}</span>
          </div>
        )}
        {wasStopped && !isRunning && !error && (
          <div className="diagnostic-message is-pending" role="status">Analysis stopped. No partial statistics are reported.</div>
        )}
        {result && !isRunning && (
          <div className={`bdix-result is-${result.status}`}>
            <div className="bdix-result-heading">
              <div>
                <span className="diagnostic-result-label">CONNECTIVITY RESULT · {result.hostname}</span>
                <strong>{verificationLabel}</strong>
              </div>
              <span className="bdix-timestamp">{new Date(result.timestampMs).toLocaleString()}</span>
            </div>
            {result.message && <p className="diagnostic-result-message">{result.message}</p>}
            <div className="bdix-addresses">
              <span>
                DNS resolution · {result.resolvedAddresses.length > 0
                  ? "Resolved"
                  : result.status === "dnsResolutionFailed"
                    ? "Failed"
                    : result.status === "timeout"
                      ? "Timed out"
                      : "No addresses returned"}
              </span>
            </div>
            {result.resolvedAddresses.length > 0 && (
              <div className="bdix-addresses">
                <span>Resolved addresses</span>
                <strong>{result.resolvedAddresses.join(" · ")}</strong>
                {result.probedAddress && <small>Probed address: {result.probedAddress}</small>}
              </div>
            )}
            {result.attempts > 0 && (
              <>
                <div className="diagnostic-stats bdix-stats">
                  <DiagnosticStat label="Average latency" value={result.averageLatencyMs === null ? "—" : `${result.averageLatencyMs.toFixed(1)} ms`} />
                  <DiagnosticStat label="Minimum latency" value={result.minLatencyMs === null ? "—" : `${result.minLatencyMs.toFixed(1)} ms`} />
                  <DiagnosticStat label="Maximum latency" value={result.maxLatencyMs === null ? "—" : `${result.maxLatencyMs.toFixed(1)} ms`} />
                  <DiagnosticStat label="Packet loss" value={result.packetLossPercent === null ? "—" : `${result.packetLossPercent.toFixed(0)}%`} />
                </div>
                <div className="bdix-probes" aria-label="Individual ICMP probe results">
                  {result.probes.map((probe) => (
                    <div className={`bdix-probe is-${probe.status}`} key={probe.attempt}>
                      <strong>Probe {probe.attempt}</strong>
                      <span>{probe.latencyMs === null ? probe.status : `${probe.latencyMs.toFixed(1)} ms`}</span>
                      {probe.detail && <small>{probe.detail}</small>}
                    </div>
                  ))}
                </div>
              </>
            )}
            <p className="bdix-caveat">
              ICMP latency and packet loss describe reachability only. They are not download/upload speeds and do not establish BDIX status.
            </p>
          </div>
        )}
      </section>

      <section className="panel bdix-panel bdix-server-panel">
        <div className="panel-heading">
          <div>
            <div className="eyebrow">USER-MANAGED TARGETS</div>
            <h2>BDIX Server List</h2>
          </div>
          <span className="diagnostic-probe-note">No addresses are preloaded</span>
        </div>
        <p className="diagnostic-description">
          Add targets supplied by your ISP or a trusted source. A target is marked verified only when you provide the source and your verification notes. FluxNet does not infer BDIX status from test results.
        </p>
        {storageError && <div className="diagnostic-message is-error" role="alert">{storageError}</div>}
        <div className="bdix-add-form">
          <label>Server name<input value={newServerName} maxLength={80} onChange={(event) => setNewServerName(event.currentTarget.value)} placeholder="ISP-provided name" /></label>
          <label>Hostname or IP<input value={newServerTarget} maxLength={253} onChange={(event) => setNewServerTarget(event.currentTarget.value)} placeholder="Provided target address" /></label>
          <button className="test-connection-button" type="button" onClick={addServer} disabled={!newServerName.trim() || !newServerTarget.trim()}>
            Add target
          </button>
        </div>
        {servers.length === 0 ? (
          <div className="bdix-empty">No saved servers. Add a target supplied by your ISP or another trusted source.</div>
        ) : (
          <div className="bdix-server-list">
            {servers.map((server) => (
              <article className="bdix-server-entry" key={server.id}>
                <div className="bdix-server-topline">
                  <input aria-label="Server name" value={server.name} maxLength={80} onChange={(event) => updateServer(server.id, { name: event.currentTarget.value })} />
                  <span className={`bdix-verification${server.verified ? " is-verified" : ""}`}>
                    {server.verified ? "BDIX verified" : "Unverified target"}
                  </span>
                  <button className="refresh-button" type="button" onClick={() => onTargetChange(server.target)}>Use target</button>
                  <button className="refresh-button" type="button" onClick={() => onServersChange(servers.filter((entry) => entry.id !== server.id))}>Remove</button>
                </div>
                <label>Target<input value={server.target} maxLength={253} onChange={(event) => updateServer(server.id, { target: event.currentTarget.value, verified: false })} /></label>
                <label>Verification source<input value={server.verificationSource} maxLength={300} onChange={(event) => updateServer(server.id, { verificationSource: event.currentTarget.value, verified: false })} placeholder="ISP notice, trusted list, or manual verification source" /></label>
                <label>Verification notes<textarea value={server.verificationNotes} maxLength={1000} rows={2} onChange={(event) => updateServer(server.id, { verificationNotes: event.currentTarget.value, verified: false })} placeholder="Record how you verified this server's BDIX status" /></label>
                <button
                  className={`bdix-verify-button${server.verified ? " is-verified" : ""}`}
                  type="button"
                  disabled={!server.verificationSource.trim() || !server.verificationNotes.trim()}
                  onClick={() => updateServer(server.id, { verified: !server.verified })}
                >
                  {server.verified ? "Mark as unverified" : "Mark BDIX verified"}
                </button>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function SpeedTestPage({
  provider,
  onProviderChange,
  endpoint,
  onEndpointChange,
  trustedEndpoint,
  onTrustedEndpointChange,
  isRunning,
  progress,
  elapsedMs,
  result,
  error,
  wasStopped,
  onStart,
  onStop,
  onProgress,
  onProgressError,
}: {
  provider: "cloudflare" | "custom";
  onProviderChange: (provider: "cloudflare" | "custom") => void;
  endpoint: string;
  onEndpointChange: (endpoint: string) => void;
  trustedEndpoint: boolean;
  onTrustedEndpointChange: (trusted: boolean) => void;
  isRunning: boolean;
  progress: SpeedTestProgress | null;
  elapsedMs: number;
  result: SpeedTestResult | null;
  error: string | null;
  wasStopped: boolean;
  onStart: () => void;
  onStop: () => void;
  onProgress: (progress: SpeedTestProgress) => void;
  onProgressError: (message: string) => void;
}) {
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let mounted = true;
    void listen<SpeedTestProgress>("speed-test-progress", (event) => {
      onProgress(event.payload);
    }).then((stopListening) => {
      if (mounted) {
        unlisten = stopListening;
      } else {
        stopListening();
      }
    }).catch((listenerError: unknown) => {
      onProgressError(
        `Could not receive speed-test progress: ${listenerError instanceof Error ? listenerError.message : String(listenerError)}`,
      );
    });
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [onProgress, onProgressError]);

  const phaseProgress = progress?.phase === "upload"
    ? 50 + (progress.percent / 2)
    : (progress?.percent ?? 0) / 2;

  return (
    <div id="network-speed-test-panel" className="speed-test-page speed-test-embedded">
      <section className="panel speed-test-panel">
        <div className="speed-test-heading speed-test-heading-split">
          <div className="speed-test-heading">
            <div className="speed-test-icon"><Icon name="speed" size={23} /></div>
            <div>
              <div className="eyebrow">ON-DEMAND THROUGHPUT TEST</div>
              <h2>Speed test</h2>
            </div>
          </div>
          <div className="header-meta speed-test-meta">
            <div className="live-indicator"><span /> ON-DEMAND TEST</div>
            <div className="updated-label">No tests run in the background</div>
          </div>
        </div>
        <p className="speed-test-copy">
          Choose Cloudflare's public speed-test service or configure a custom HTTPS server you trust.
        </p>
        <label className="speed-endpoint-label" htmlFor="speed-test-provider">Test server</label>
        <CustomSelect
          id="speed-test-provider"
          className="speed-endpoint-input"
          value={provider}
          ariaLabel="Test server"
          disabled={isRunning}
          options={[
            { value: "cloudflare", label: "Cloudflare public speed test" },
            { value: "custom", label: "Custom server" },
          ]}
          onChange={(selectedProvider) => {
            if (selectedProvider === "cloudflare" || selectedProvider === "custom") {
              onProviderChange(selectedProvider);
            }
          }}
        />
        {provider === "cloudflare" ? (
          <div className="speed-contract">
            <strong>Cloudflare endpoints</strong>
            <ul>
              <li><code>GET https://speed.cloudflare.com/__down?bytes=5242880</code></li>
              <li><code>POST https://speed.cloudflare.com/__up</code> with a 5 MiB <code>application/octet-stream</code> body.</li>
            </ul>
          </div>
        ) : (
          <>
            <label className="speed-endpoint-label" htmlFor="speed-test-endpoint">Custom HTTPS server origin</label>
            <input
              id="speed-test-endpoint"
              className="speed-endpoint-input"
              type="url"
              autoComplete="url"
              placeholder="https://speed.example.com"
              value={endpoint}
              disabled={isRunning}
              onChange={(event) => {
                onEndpointChange(event.currentTarget.value);
                onTrustedEndpointChange(false);
              }}
            />
            <div className="speed-contract">
              <strong>Required custom-server behavior</strong>
              <ul>
                <li><code>GET /download?bytes=5242880</code> returns exactly 5 MiB of data.</li>
                <li><code>POST /upload</code> consumes exactly 5 MiB of binary data and returns a successful HTTP status.</li>
                <li>Use HTTPS with a valid certificate; redirects are not followed.</li>
              </ul>
            </div>
          </>
        )}
        <label className="speed-trust-check">
          <input
            type="checkbox"
            checked={trustedEndpoint}
            disabled={isRunning}
            onChange={(event) => onTrustedEndpointChange(event.currentTarget.checked)}
          />
          <span>
            {provider === "cloudflare"
              ? "I understand this test sends data to Cloudflare and have reviewed the endpoint behavior above."
              : "I trust this endpoint and have verified that it supports both tests above."}
          </span>
        </label>

        <div className="speed-data-warning">
          <span className="warning-icon">!</span>
          <span>Each run transfers up to 5 MiB down and 5 MiB up. A speed test consumes data. Results depend on this server, its load, and the network route to it.</span>
        </div>

        <div className="speed-actions">
          {!isRunning ? (
            <button
              className="test-connection-button speed-start-button"
              type="button"
              disabled={(provider === "custom" && !endpoint.trim()) || !trustedEndpoint}
              onClick={onStart}
            >
              <Icon name="speed" size={17} /> Start speed test
            </button>
          ) : (
            <button className="speed-stop-button" type="button" onClick={onStop}>
              Stop test
            </button>
          )}
          {isRunning && (
            <span className="speed-elapsed">
              Elapsed <strong>{(elapsedMs / 1000).toFixed(1)} s</strong>
            </span>
          )}
        </div>

        {provider === "custom" && !endpoint.trim() && !isRunning && (
          <div className="speed-config-hint">Configure a trusted endpoint to enable the test.</div>
        )}

        {isRunning && (
          <div className="speed-progress" role="status" aria-live="polite">
            <div className="speed-progress-header">
              <strong>{progress?.phase === "upload" ? "Uploading test data" : "Downloading test data"}</strong>
              <span>{Math.floor(phaseProgress)}%</span>
            </div>
            <div
              className="speed-progress-track"
              role="progressbar"
              aria-valuenow={phaseProgress}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <span style={{ width: `${phaseProgress}%` }} />
            </div>
            <div className="speed-progress-detail">
              {progress
                ? `${formatBytes(progress.bytesTransferred)} of ${formatBytes(progress.totalBytes)} · ${progress.phase === "upload" ? "Upload" : "Download"} phase`
                : "Preparing the download phase…"}
              <span>{(elapsedMs / 1000).toFixed(1)} s elapsed</span>
            </div>
          </div>
        )}

        {error && !isRunning && (
          <div className="diagnostic-message is-error speed-test-message" role="alert">
            <strong>Speed test could not complete</strong>
            <span>{error}</span>
          </div>
        )}
        {wasStopped && !isRunning && !error && (
          <div className="diagnostic-message is-pending speed-test-message" role="status">
            Speed test stopped. No partial throughput results are reported.
          </div>
        )}
        {result && !isRunning && !error && !wasStopped && (
          <div className="speed-results">
            <div className="speed-result-heading">
              <div>
                <div className="eyebrow">MEASURED RESULT</div>
                <h2>Test complete</h2>
              </div>
              <span>{(result.elapsedMs / 1000).toFixed(1)} s total</span>
            </div>
            <div className="speed-result-metrics">
              <SpeedResultMetric
                label="Download"
                value={result.downloadMbps}
                duration={result.downloadElapsedMs}
                icon="download"
              />
              <SpeedResultMetric
                label="Upload"
                value={result.uploadMbps}
                duration={result.uploadElapsedMs}
                icon="upload"
              />
            </div>
            <p className="speed-result-caveat">
              Measured from {result.endpoint}. Results vary with server load and the route between this device and the test server.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}

function SpeedResultMetric({
  label,
  value,
  duration,
  icon,
}: {
  label: string;
  value: number;
  duration: number;
  icon: "download" | "upload";
}) {
  return (
    <article className="speed-result-card">
      <div className="speed-result-label"><span><Icon name={icon} size={18} /></span>{label}</div>
      <strong>{value.toFixed(2)}<small> Mbps</small></strong>
      <span className="speed-result-duration">Elapsed {(duration / 1000).toFixed(2)} s</span>
    </article>
  );
}

function formatBytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function loadSavedBdixServers(): { servers: SavedBdixServer[]; error: string | null } {
  try {
    const stored = localStorage.getItem("fluxnet.bdix-servers");
    if (!stored) return { servers: [], error: null };
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) {
      throw new Error("Saved BDIX server data is not a list.");
    }
    const servers = parsed.filter((item): item is SavedBdixServer => (
      typeof item === "object"
      && item !== null
      && "id" in item && typeof item.id === "string"
      && "name" in item && typeof item.name === "string"
      && "target" in item && typeof item.target === "string"
      && "verificationSource" in item && typeof item.verificationSource === "string"
      && "verificationNotes" in item && typeof item.verificationNotes === "string"
      && "verified" in item && typeof item.verified === "boolean"
    ));
    if (servers.length !== parsed.length) {
      throw new Error("Saved BDIX server data contains invalid entries.");
    }
    return {
      servers: servers.map((server) => ({
        ...server,
        verified: server.verified
          && Boolean(server.verificationSource.trim())
          && Boolean(server.verificationNotes.trim()),
      })),
      error: null,
    };
  } catch (loadError) {
    return {
      servers: [],
      error: `Could not load saved BDIX server entries: ${loadError instanceof Error ? loadError.message : String(loadError)}`,
    };
  }
}

function formatDownloadBytes(bytes: number | null): string {
  if (bytes === null) return "Unknown size";
  if (bytes < 1000) return `${bytes} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = -1;
  do {
    value /= 1000;
    unitIndex += 1;
  } while (value >= 1000 && unitIndex < units.length - 1);
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "—";
  if (seconds < 60) return `${Math.ceil(seconds)} sec`;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.ceil(seconds % 60);
  return `${minutes} min ${remainder} sec`;
}

function displayDownloadUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "HTTP(S) download URL";
  }
}

type BrowserBridgeStatus = {
  connectionStatus: "connected" | "disconnected" | "awaitingPairing";
  lastHandshakeAtMs: number | null;
  nativeHostStatus: "installed" | "notInstalled" | "unsupported";
  registeredBrowsers: string[];
};

type BrowserMediaResource = {
  url: string;
  mediaType: string;
  pageTitle: string;
  pageDomain: string;
  tabId?: number | null;
  filename?: string | null;
  mimeType?: string | null;
  totalBytes?: number | null;
  observedBytes: number | null;
  width: number | null;
  height: number | null;
  hlsPlaylist?: HlsPlaylist | null;
  receivedAtMs: number;
  queueState: "detected" | "unsupported" | "queued" | "completed" | "expired" | "error";
  message: string | null;
};

type HlsByteRange = {
  length: number;
  offset: number;
};

type HlsResource = {
  url: string;
  byteRange?: HlsByteRange | null;
};

type HlsPlaylist = {
  version: 1;
  container: "fmp4";
  manifestSizeBytes: number;
  init: HlsResource;
  segments: HlsResource[];
  expectedBytes: number | null;
};

type BrowserMediaPayload = Omit<BrowserMediaResource, "queueState" | "message">;

function DownloadManagerPage({
  defaultDownloadDirectory,
  onOpenFileInfoDialog,
  onOpenProgressDialog,
}: {
  defaultDownloadDirectory: string | null;
  onOpenFileInfoDialog: (request: PendingFileInfoRequest) => void;
  onOpenProgressDialog: (downloadId: string) => void;
}) {
  const [url, setUrl] = useState("");
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [discoveredWebsiteUrl, setDiscoveredWebsiteUrl] = useState<string | null>(null);
  const [websiteDiscovery, setWebsiteDiscovery] = useState<VideoDiscovery | null>(null);
  const [selectedWebsiteFormat, setSelectedWebsiteFormat] = useState<string>("bestAvailable");
  const [websiteDiscovering, setWebsiteDiscovering] = useState(false);
  const [websiteQueueing, setWebsiteQueueing] = useState(false);
  const [websiteError, setWebsiteError] = useState<string | null>(null);
  const [entries, setEntries] = useState<DownloadEntry[]>([]);
  const [settings, setSettings] = useState<DownloadSettings>({
    maxConcurrent: 2,
    bandwidthLimitMbps: 0,
    notifyOnComplete: false,
    notifyOnFailure: false,
  });
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ kind: "success" | "cancelled" | "error"; message: string } | null>(null);
  const [inputMode, setInputMode] = useState<"direct" | "website">("direct");
  const [showLimits, setShowLimits] = useState(false);

  const upsertEntry = useCallback((incoming: DownloadEntry) => {
    setEntries((current) => {
      const index = current.findIndex((entry) => entry.id === incoming.id);
      if (index < 0) return [...current, incoming];
      const next = [...current];
      if (next[index].updatedAtMs <= incoming.updatedAtMs) next[index] = incoming;
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [downloadEntries, downloadSettings] = await Promise.all([
        invoke<DownloadEntry[]>("get_downloads"),
        invoke<DownloadSettings>("get_download_settings"),
      ]);
      setEntries(downloadEntries);
      setSettings(downloadSettings);
      setFeedback(null);
    } catch (loadError) {
      setFeedback({
        kind: "error",
        message: loadError instanceof Error ? loadError.message : String(loadError),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<DownloadEntry>("download-manager-update", (event) => {
      upsertEntry(event.payload);
    }).then((stopListening) => {
      if (disposed) stopListening();
      else unlisten = stopListening;
    }).catch((listenError: unknown) => {
      setFeedback({
        kind: "error",
        message: `Could not subscribe to download progress: ${listenError instanceof Error ? listenError.message : String(listenError)}`,
      });
    });
    void refresh();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refresh, upsertEntry]);

  const runAction = useCallback(async (action: () => Promise<unknown>, successMessage?: string) => {
    try {
      await action();
      if (successMessage) setFeedback({ kind: "success", message: successMessage });
      else setFeedback(null);
    } catch (actionError) {
      setFeedback({
        kind: "error",
        message: actionError instanceof Error ? actionError.message : String(actionError),
      });
    }
  }, []);

  const startDownload = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFeedback(null);
    const trimmedUrl = url.trim();
    try {
      const filename = await invoke<string>("get_download_filename", {
        url: trimmedUrl,
        directory: defaultDownloadDirectory,
      });
      onOpenFileInfoDialog({
        kind: "direct",
        url: trimmedUrl,
        filename,
        hlsPlaylist: null,
        onQueued: (created) => {
          upsertEntry(created);
          setUrl("");
          setFeedback({ kind: "success", message: "Download added to the queue." });
        },
        onDismissed: () => {
          setFeedback({ kind: "cancelled", message: "Download canceled; no destination was selected." });
        },
      });
    } catch (startError) {
      setFeedback({
        kind: "error",
        message: startError instanceof Error ? startError.message : String(startError),
      });
    }
  }, [defaultDownloadDirectory, onOpenFileInfoDialog, upsertEntry, url]);

  const discoverWebsiteVideo = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setWebsiteError(null);
    setFeedback(null);
    const validated = validateWebsitePageUrl(websiteUrl);
    if (!validated.ok) {
      setWebsiteDiscovery(null);
      setDiscoveredWebsiteUrl(null);
      setWebsiteError(validated.error);
      return;
    }
    setWebsiteDiscovering(true);
    setWebsiteDiscovery(null);
    setDiscoveredWebsiteUrl(null);
    try {
      const discovered = await invoke<VideoDiscovery>("discover_website_media", {
        url: validated.url,
      });
      setWebsiteDiscovery(discovered);
      setDiscoveredWebsiteUrl(validated.url);
      setSelectedWebsiteFormat(resolveDefaultWebsiteSelection(discovered, null));
    } catch (discoverError) {
      setWebsiteError(
        discoverError instanceof Error ? discoverError.message : String(discoverError),
      );
    } finally {
      setWebsiteDiscovering(false);
    }
  }, [websiteUrl]);

  const selectedWebsiteExtension = resolveWebsiteContainerExtension(
    websiteDiscovery,
    selectedWebsiteFormat,
  );
  const bestAvailableExtension = resolveWebsiteContainerExtension(
    websiteDiscovery,
    "bestAvailable",
  );

  const startWebsiteDownload = useCallback(async () => {
    if (!websiteDiscovery || !discoveredWebsiteUrl) return;
    setWebsiteError(null);
    setFeedback(null);
    const expectedExtension = resolveWebsiteContainerExtension(
      websiteDiscovery,
      selectedWebsiteFormat,
    );
    if (!expectedExtension) {
      setWebsiteError("Choose an available muxed MP4 or WebM format before downloading.");
      return;
    }
    setWebsiteQueueing(true);
    try {
      let pageDomain: string | null = null;
      try {
        pageDomain = new URL(discoveredWebsiteUrl).hostname;
      } catch {
        pageDomain = null;
      }
      const resolvedSelection = resolveDefaultWebsiteSelection(websiteDiscovery, selectedWebsiteFormat);
      const resolvedExt = resolveWebsiteContainerExtension(websiteDiscovery, resolvedSelection) ?? "mp4";
      const suggestedFilename = await invoke<string>("get_download_filename", {
        url: discoveredWebsiteUrl,
        pageTitle: websiteDiscovery.title,
        pageDomain,
        mediaType: resolvedExt,
        directory: defaultDownloadDirectory,
      });
      const ensuredFilename = replaceMediaPathExtension(suggestedFilename, resolvedExt);
      const isAudio = ["mp3", "m4a", "opus", "flac", "wav"].includes(resolvedExt);
      onOpenFileInfoDialog({
        kind: "website",
        url: discoveredWebsiteUrl,
        filename: ensuredFilename,
        mimeType: isAudio ? `audio/${resolvedExt === "mp3" ? "mpeg" : resolvedExt}` : `video/${resolvedExt}`,
        fileSizeBytes: resolveWebsiteEstimatedFileSize(websiteDiscovery, resolvedSelection),
        websiteCatalog: websiteDiscovery,
        websiteFormatSelection: resolvedSelection,
        onQueued: (created) => {
          upsertEntry(created);
          setFeedback({
            kind: "success",
            message: `Website video "${websiteDiscovery.title}" added to the Download Manager queue.`,
          });
        },
        onDismissed: () => {
          setFeedback({
            kind: "cancelled",
            message: "Website video download canceled; no destination was selected.",
          });
        },
      });
    } catch (queueError) {
      setWebsiteError(
        queueError instanceof Error ? queueError.message : String(queueError),
      );
    } finally {
      setWebsiteQueueing(false);
    }
  }, [
    defaultDownloadDirectory,
    discoveredWebsiteUrl,
    onOpenFileInfoDialog,
    selectedWebsiteFormat,
    upsertEntry,
    websiteDiscovery,
  ]);

  const activeCount = entries.filter((entry) => (
    entry.status === "queued" || entry.status === "downloading"
  )).length;
  const completedCount = entries.filter((entry) => entry.status === "completed").length;
  const totalSpeedBps = entries.reduce(
    (sum, entry) => (entry.status === "downloading" ? sum + Math.max(0, entry.speedBytesPerSecond || 0) : sum),
    0,
  );
  const formattedTotalSpeed = totalSpeedBps >= 1_000_000
    ? `${(totalSpeedBps / 1_000_000).toFixed(2)} MB/s`
    : totalSpeedBps >= 1_000
      ? `${(totalSpeedBps / 1_000).toFixed(0)} KB/s`
      : "0.0 MB/s";
  const sortedEntries = [...entries].sort((a, b) => b.createdAtMs - a.createdAtMs);

  return (
    <div className="page download-page downloads-home">
      <header className="dl-topbar">
        <div className="dl-topbar-left">
          <h1 className="dl-topbar-title">Downloads</h1>
          <span className="dl-topbar-count tabular-nums">
            {activeCount > 0 ? `${activeCount} active` : `${entries.length} total`}
          </span>
        </div>
        <div className="dl-topbar-right">
          <span
            className={`dl-topbar-speed${totalSpeedBps > 0 ? "" : " is-idle"}`}
            title="Live combined download speed"
          >
            <Download size={14} strokeWidth={1.75} aria-hidden="true" />
            {formattedTotalSpeed}
          </span>
          <button
            className="dl-icon-btn"
            type="button"
            title="Download limits & notifications"
            aria-label="Download limits and notifications"
            aria-expanded={showLimits}
            onClick={() => setShowLimits((open) => !open)}
          >
            <SlidersHorizontal size={17} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button
            className="dl-icon-btn"
            type="button"
            title="Refresh downloads"
            aria-label="Refresh downloads"
            onClick={() => void refresh()}
            disabled={loading}
          >
            <RefreshCw size={17} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </header>

      <section className="dl-paste-bar" aria-label="Add download">
        {inputMode === "direct" ? (
          <form className="dl-paste-row" onSubmit={(event) => void startDownload(event)}>
            <div className="dl-paste-input-wrap">
              <span className="dl-paste-input-icon"><Link size={16} strokeWidth={1.75} aria-hidden="true" /></span>
              <input
                id="download-url"
                className="dl-paste-input"
                type="url"
                inputMode="url"
                maxLength={8192}
                autoComplete="url"
                placeholder="Paste a direct file URL (https://example.com/file.zip)"
                aria-label="Direct file URL"
                value={url}
                onChange={(event) => setUrl(event.currentTarget.value)}
                required
              />
            </div>
            <button className="fn-btn-primary dl-paste-btn" type="submit" disabled={!url.trim()}>
              <Download size={16} strokeWidth={1.75} aria-hidden="true" />
              Download
            </button>
          </form>
        ) : (
          <form className="dl-paste-row" onSubmit={(event) => void discoverWebsiteVideo(event)}>
            <div className="dl-paste-input-wrap">
              <span className="dl-paste-input-icon"><Video size={16} strokeWidth={1.75} aria-hidden="true" /></span>
              <input
                id="website-download-url"
                className="dl-paste-input"
                type="url"
                inputMode="url"
                maxLength={8192}
                autoComplete="url"
                placeholder="Paste a public video page URL (https://youtube.com/watch?v=...)"
                aria-label="Website video page URL"
                value={websiteUrl}
                disabled={websiteDiscovering || websiteQueueing}
                onChange={(event) => {
                  const nextValue = event.currentTarget.value;
                  setWebsiteUrl(nextValue);
                  setWebsiteError(null);
                  if (discoveredWebsiteUrl && nextValue.trim() !== discoveredWebsiteUrl) {
                    setWebsiteDiscovery(null);
                    setDiscoveredWebsiteUrl(null);
                  }
                }}
                required
              />
            </div>
            <button
              className="fn-btn-primary dl-paste-btn"
              type="submit"
              disabled={websiteDiscovering || websiteQueueing || !websiteUrl.trim()}
            >
              <Video size={16} strokeWidth={1.75} aria-hidden="true" />
              {websiteDiscovering ? "Discovering…" : "Discover"}
            </button>
          </form>
        )}

        <div className="dl-paste-tools">
          <div className="dl-mode-pills" role="tablist" aria-label="Download input mode">
            <button
              type="button"
              role="tab"
              aria-selected={inputMode === "direct"}
              className={`dl-mode-pill${inputMode === "direct" ? " active" : ""}`}
              onClick={() => setInputMode("direct")}
            >
              Direct link
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inputMode === "website"}
              className={`dl-mode-pill${inputMode === "website" ? " active" : ""}`}
              onClick={() => setInputMode("website")}
            >
              Website video
            </button>
          </div>
          {completedCount > 0 && (
            <button
              className="fn-btn-ghost"
              type="button"
              style={{ padding: "4px 10px", fontSize: "12px" }}
              onClick={() => void runAction(
                async () => {
                  await invoke("clear_completed_downloads");
                  setEntries((current) => current.filter((entry) => entry.status !== "completed"));
                },
                "Completed history cleared. Downloaded files were not deleted.",
              )}
            >
              <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              Clear completed ({completedCount})
            </button>
          )}
        </div>

        {websiteDiscovering && (
          <div className="diagnostic-message is-pending website-discovery-message" role="status" aria-live="polite">
            Inspecting public page metadata for available formats…
          </div>
        )}

        {websiteError && !websiteDiscovering && (
          <div className="diagnostic-message is-error website-discovery-message" role="alert">
            <strong>Website video request could not complete</strong>
            <span>{websiteError}</span>
          </div>
        )}

        {websiteDiscovery && discoveredWebsiteUrl && !websiteDiscovering && (
          <div className="website-discovery-result">
            <div className="website-discovery-header">
              <div>
                <span className="diagnostic-result-label">
                  DISCOVERED VIDEO · {websiteDiscovery.extractor.toUpperCase()}
                </span>
                <strong>{websiteDiscovery.title}</strong>
              </div>
              <div className="website-discovery-badges">
                {websiteDiscovery.durationSeconds !== null && (
                  <span>Duration {formatDuration(websiteDiscovery.durationSeconds)}</span>
                )}
                <span>
                  {websiteDiscovery.formats.length} format{websiteDiscovery.formats.length === 1 ? "" : "s"}
                </span>
              </div>
            </div>

            <div className="website-format-picker">
              <div className="settings-field" title={AUDIO_SOURCE_HONEST_NOTE}>
                <span>Quality / Audio format</span>
                {(() => {
                  const ladder = buildWebsiteQualityLadder(websiteDiscovery);
                  const groups = [
                    ...(websiteDiscovery.bestAvailable
                      ? [{
                          label: "",
                          options: [{
                            value: "bestAvailable",
                            label: `Best Available (${(bestAvailableExtension ?? "mp4").toUpperCase()})`,
                          }],
                        }]
                      : []),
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
                          ? `${rung.downscaled ? "~" : ""}${formatDownloadBytes(rung.estimatedBytes)}`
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
                        meta: audio.estimatedBytes ? `~${formatDownloadBytes(audio.estimatedBytes)}` : undefined,
                      })),
                    },
                    {
                      label: "Raw stream IDs",
                      options: websiteDiscovery.formats.map((format) => {
                        const details = formatDiscoveredFormatDetails(format, formatDownloadBytes);
                        return {
                          value: format.formatId,
                          label: details.label,
                        };
                      }),
                    },
                  ];
                  return (
                    <CustomSelect
                      id="website-format-select"
                      value={selectedWebsiteFormat}
                      ariaLabel="Quality or audio format"
                      disabled={websiteQueueing}
                      title={AUDIO_SOURCE_HONEST_NOTE}
                      groups={groups}
                      onChange={(val) => {
                        setSelectedWebsiteFormat(val);
                        setWebsiteError(null);
                      }}
                    />
                  );
                })()}
              </div>
            </div>

            <div className="website-download-actions">
              <span>
                Destination uses <code>.{selectedWebsiteExtension ?? "mp4"}</code>.
              </span>
              <button
                className="fn-btn-primary"
                type="button"
                style={{ padding: "8px 14px" }}
                disabled={websiteQueueing || !selectedWebsiteExtension}
                onClick={() => void startWebsiteDownload()}
              >
                <Download size={16} strokeWidth={1.75} aria-hidden="true" />
                {websiteQueueing ? "Opening…" : `Download .${selectedWebsiteExtension ?? "mp4"}`}
              </button>
            </div>
          </div>
        )}
      </section>

      {showLimits && (
        <section className="dl-inline-disclosure" aria-label="Download limits and notifications">
          <div className="download-settings">
            <label>
              Concurrent downloads
              <CustomSelect
                value={String(settings.maxConcurrent)}
                ariaLabel="Concurrent downloads"
                options={[1, 2, 3, 4].map((value) => ({ value: String(value), label: String(value) }))}
                onChange={(val) => {
                  const maxConcurrent = Number(val);
                  void runAction(async () => {
                    await invoke("configure_download_limits", {
                      maxConcurrent,
                      bandwidthLimitMbps: settings.bandwidthLimitMbps,
                    });
                    setSettings((current) => ({ ...current, maxConcurrent }));
                  });
                }}
              />
            </label>
            <label>
              Bandwidth limit
              <CustomSelect
                value={String(settings.bandwidthLimitMbps)}
                ariaLabel="Bandwidth limit"
                options={[0, 0.25, 0.5, 1, 2, 5, 10].map((value) => ({
                  value: String(value),
                  label: value === 0 ? "Unlimited" : `${value} Mbps`,
                }))}
                onChange={(val) => {
                  const bandwidthLimitMbps = Number(val);
                  void runAction(async () => {
                    await invoke("configure_download_limits", {
                      maxConcurrent: settings.maxConcurrent,
                      bandwidthLimitMbps,
                    });
                    setSettings((current) => ({ ...current, bandwidthLimitMbps }));
                  });
                }}
              />
            </label>
            <label className="download-notification-toggle">
              <input
                type="checkbox"
                checked={settings.notifyOnComplete}
                onChange={(event) => {
                  const notifyOnComplete = event.currentTarget.checked;
                  void runAction(async () => {
                    await invoke("configure_download_notification_preferences", {
                      notifyOnComplete,
                      notifyOnFailure: settings.notifyOnFailure,
                    });
                    setSettings((current) => ({ ...current, notifyOnComplete }));
                  });
                }}
              />
              Completion notifications
            </label>
            <label className="download-notification-toggle">
              <input
                type="checkbox"
                checked={settings.notifyOnFailure}
                onChange={(event) => {
                  const notifyOnFailure = event.currentTarget.checked;
                  void runAction(async () => {
                    await invoke("configure_download_notification_preferences", {
                      notifyOnComplete: settings.notifyOnComplete,
                      notifyOnFailure,
                    });
                    setSettings((current) => ({ ...current, notifyOnFailure }));
                  });
                }}
              />
              Failure notifications
            </label>
          </div>
        </section>
      )}

      {feedback && (
        <div className={`download-feedback is-${feedback.kind}`} role={feedback.kind === "error" ? "alert" : "status"}>
          {feedback.message}
        </div>
      )}

      {loading && entries.length === 0 ? (
        <div className="dl-empty">
          <strong>Loading downloads…</strong>
        </div>
      ) : sortedEntries.length === 0 ? (
        <div className="dl-empty">
          <Download size={22} strokeWidth={1.75} aria-hidden="true" />
          <strong>No downloads yet</strong>
          <span>Paste a link above or click the FluxNet icon on any video.</span>
        </div>
      ) : (
        <div className="dl-list" role="list" aria-label="Downloads">
          {sortedEntries.map((entry) => {
            const percent = entry.totalBytes && entry.totalBytes > 0
              ? Math.min(100, (entry.downloadedBytes / entry.totalBytes) * 100)
              : null;
            const isActive = entry.status === "queued" || entry.status === "downloading" || entry.status === "paused";
            const isCompleted = entry.status === "completed";
            const isFailed = entry.status === "failed" || entry.status === "cancelled";
            const qualityLabel = entry.websiteMedia
              ? [
                  entry.websiteMedia.height ? `${entry.websiteMedia.height}p` : null,
                  entry.websiteMedia.container.toUpperCase(),
                ].filter(Boolean).join(" ")
              : null;
            const sizeLabel = isCompleted
              ? formatDownloadBytes(entry.totalBytes ?? entry.downloadedBytes)
              : `${formatDownloadBytes(entry.downloadedBytes)} / ${formatDownloadBytes(entry.totalBytes)}`;
            const speedLabel = entry.status === "downloading" && entry.speedBytesPerSecond > 0
              ? `${(entry.speedBytesPerSecond / 1_000_000).toFixed(2)} MB/s`
              : null;
            const etaLabel = entry.status === "downloading" && entry.remainingSeconds !== null && entry.remainingSeconds > 0
              ? `${formatDuration(entry.remainingSeconds)} left`
              : entry.status === "paused"
                ? "Paused"
                : entry.status === "queued"
                  ? (entry.websiteMedia?.preparing ? "Preparing…" : "Queued")
                  : entry.status === "cancelled"
                    ? "Cancelled"
                    : entry.status === "failed"
                      ? "Failed"
                      : null;

            return (
              <article
                className={`dl-row${isActive ? " is-active" : ""}${isCompleted ? " is-completed" : ""}${isFailed ? " is-failed" : ""}`}
                key={entry.id}
                role="listitem"
              >
                <div className="dl-row-thumb" aria-hidden="true">
                  {isCompleted ? (
                    <Check size={17} strokeWidth={1.75} />
                  ) : entry.websiteMedia ? (
                    <Video size={17} strokeWidth={1.75} />
                  ) : (
                    <Download size={17} strokeWidth={1.75} />
                  )}
                </div>

                <div
                  className="dl-row-main"
                  style={{ cursor: isActive ? "pointer" : undefined }}
                  onClick={() => {
                    if (isActive) onOpenProgressDialog(entry.id);
                  }}
                >
                  <div className="dl-row-header">
                    <span className="dl-row-title" title={`${entry.destination} (${displayDownloadUrl(entry.url)})`}>{entry.filename}</span>
                  </div>
                  <div className="dl-row-meta">
                    {qualityLabel && <span>{qualityLabel}</span>}
                    {qualityLabel && <span>·</span>}
                    <span>{sizeLabel}</span>
                    {speedLabel && <><span>·</span><span>{speedLabel}</span></>}
                    {etaLabel && <><span>·</span><span>{etaLabel}</span></>}
                  </div>
                  {isActive && (
                    <div className="dl-row-progress-wrap">
                      <div className="dl-row-progress-track" aria-label="Download progress">
                        <span className="dl-row-progress-fill" style={{ width: `${percent ?? 0}%` }} />
                      </div>
                      <span className="dl-row-percent">
                        {percent === null ? "…" : `${Math.round(percent)}%`}
                      </span>
                    </div>
                  )}
                  {entry.error && <div className="dl-row-error" role="alert">{entry.error}</div>}
                </div>

                <div className="dl-row-right">
                  {isCompleted && (
                    <span className="dl-completed-badge" title={`Completed ${new Date(entry.updatedAtMs).toLocaleString()}`}>
                      <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                    </span>
                  )}
                  <div className="dl-row-actions">
                    {entry.status === "downloading" && (
                      <button
                        className="dl-icon-btn"
                        type="button"
                        title="Pause download"
                        aria-label={`Pause ${entry.filename}`}
                        onClick={() => void runAction(() => invoke("pause_download", { id: entry.id }))}
                      >
                        <Pause size={16} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    )}
                    {entry.status === "paused" && (
                      <button
                        className="dl-icon-btn"
                        type="button"
                        title="Resume download"
                        aria-label={`Resume ${entry.filename}`}
                        onClick={() => void runAction(() => invoke("resume_download", { id: entry.id }))}
                      >
                        <Play size={16} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    )}
                    {isActive && (
                      <>
                        <button
                          className="dl-icon-btn"
                          type="button"
                          title="Open progress window"
                          aria-label={`Progress details for ${entry.filename}`}
                          onClick={() => onOpenProgressDialog(entry.id)}
                        >
                          <ExternalLink size={16} strokeWidth={1.75} aria-hidden="true" />
                        </button>
                        <button
                          className="dl-icon-btn is-danger"
                          type="button"
                          title="Cancel download"
                          aria-label={`Cancel ${entry.filename}`}
                          onClick={() => void runAction(() => invoke("cancel_download", { id: entry.id }))}
                        >
                          <X size={16} strokeWidth={1.75} aria-hidden="true" />
                        </button>
                      </>
                    )}
                    {canRetryDownloadDirectly(entry) && (
                      <button
                        className="dl-icon-btn"
                        type="button"
                        title="Retry download"
                        aria-label={`Retry ${entry.filename}`}
                        onClick={() => void runAction(() => invoke("retry_download", { id: entry.id, restart: false }))}
                      >
                        <RotateCcw size={16} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    )}
                    {isFailed && entry.websiteMedia && (
                      <button
                        className="dl-icon-btn"
                        type="button"
                        title="Re-discover video URL"
                        aria-label={`Re-discover ${entry.filename}`}
                        onClick={() => {
                          setInputMode("website");
                          setWebsiteUrl(entry.url);
                          setWebsiteDiscovery(null);
                          setDiscoveredWebsiteUrl(null);
                          setWebsiteError(null);
                          window.setTimeout(() => document.getElementById("website-download-url")?.focus(), 40);
                        }}
                      >
                        <RotateCcw size={16} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    )}
                    {isCompleted && (
                      <button
                        className="dl-icon-btn"
                        type="button"
                        title="Open containing folder"
                        aria-label={`Open folder for ${entry.filename}`}
                        onClick={() => void runAction(() => invoke("open_download_containing_folder", { id: entry.id }))}
                      >
                        <FolderOpen size={16} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

function App() {
  const [activePage, setActivePage] = useState<"Downloads" | "Network" | "Settings">("Downloads");
  const [networkTab, setNetworkTab] = useState<"overview" | "bdix" | "monitoring" | "speedtest">("overview");
  const navigateTo = useCallback((target: string) => {
    switch (target) {
      case "Downloads":
      case "Download Manager":
      case "Dashboard":
        setActivePage("Downloads");
        break;
      case "Network":
      case "Network Interfaces":
        setActivePage("Network");
        setNetworkTab("overview");
        break;
      case "BDIX Analysis":
      case "BDIX":
        setActivePage("Network");
        setNetworkTab("bdix");
        break;
      case "Network Monitoring":
      case "Monitoring":
        setActivePage("Network");
        setNetworkTab("monitoring");
        break;
      case "Speed Test":
        setActivePage("Network");
        setNetworkTab("speedtest");
        break;
      case "Settings":
        setActivePage("Settings");
        break;
      default:
        setActivePage("Downloads");
        break;
    }
  }, []);
  const [appSettings, setAppSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [pendingFileInfo, setPendingFileInfo] = useState<PendingFileInfoRequest | null>(null);
  const [progressDialogId, setProgressDialogId] = useState<string | null>(null);
  const [completedDialogEntry, setCompletedDialogEntry] = useState<DownloadEntry | null>(null);
  const [liveDownloads, setLiveDownloads] = useState<Record<string, DownloadEntry>>({});
  const previousDownloadStatusesRef = useRef<Record<string, DownloadEntry["status"]>>({});
  const showCompleteDialogRef = useRef(true);
  const progressDialogIdRef = useRef<string | null>(null);
  showCompleteDialogRef.current = appSettings.showDownloadCompleteDialog !== false;
  progressDialogIdRef.current = progressDialogId;
  const [appSettingsLoaded, setAppSettingsLoaded] = useState(false);
  const [settingsBootstrapError, setSettingsBootstrapError] = useState<string | null>(null);
  const [installedVersion, setInstalledVersion] = useState<string | null>(null);
  const [updaterConfigured, setUpdaterConfigured] = useState<boolean | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>("unavailable");
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [availableUpdate, setAvailableUpdate] = useState<Update | null>(null);
  const [updateDownloaded, setUpdateDownloaded] = useState(false);
  const [downloadedBytes, setDownloadedBytes] = useState(0);
  const [updateContentLength, setUpdateContentLength] = useState<number | null>(null);
  const [showTrayNotice, setShowTrayNotice] = useState(
    () => localStorage.getItem("fluxnet.tray-notice-dismissed") !== "true",
  );
  const [interfaces, setInterfaces] = useState<NetworkInterface[] | null>(null);
  const [_networkTelemetry, setNetworkTelemetry] = useState<QualityMonitorUpdate | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [diagnosticHostname, setDiagnosticHostname] = useState("1.1.1.1");
  const [diagnostic, setDiagnostic] = useState<ConnectivityDiagnostic | null>(null);
  const [isDiagnosticLoading, setIsDiagnosticLoading] = useState(false);
  const [diagnosticError, setDiagnosticError] = useState<string | null>(null);
  const [bdixTarget, setBdixTarget] = useState("");
  const [bdixProbeCount, setBdixProbeCount] = useState(4);
  const [bdixTimeoutMs, setBdixTimeoutMs] = useState(1200);
  const [bdixResult, setBdixResult] = useState<BdixAnalysisResult | null>(null);
  const [isBdixRunning, setIsBdixRunning] = useState(false);
  const [bdixError, setBdixError] = useState<string | null>(null);
  const [bdixWasStopped, setBdixWasStopped] = useState(false);
  const [bdixServerList, setBdixServerList] = useState(loadSavedBdixServers);
  const [speedTestProvider, setSpeedTestProvider] = useState<"cloudflare" | "custom">("cloudflare");
  const [speedEndpoint, setSpeedEndpoint] = useState("");
  const [trustedEndpoint, setTrustedEndpoint] = useState(false);
  const [isSpeedTestRunning, setIsSpeedTestRunning] = useState(false);
  const [speedTestProgress, setSpeedTestProgress] = useState<SpeedTestProgress | null>(null);
  const [speedTestElapsedMs, setSpeedTestElapsedMs] = useState(0);
  const [speedTestResult, setSpeedTestResult] = useState<SpeedTestResult | null>(null);
  const [speedTestError, setSpeedTestError] = useState<string | null>(null);
  const [speedTestWasStopped, setSpeedTestWasStopped] = useState(false);
  const [browserHandoffNotice, setBrowserHandoffNotice] = useState<string | null>(null);
  const [browserHandoffError, setBrowserHandoffError] = useState<string | null>(null);
  const speedTestStartedAt = useRef<number | null>(null);
  const interfaceRefreshInFlight = useRef(false);
  const runBrowserHandoff = useRef(createBrowserHandoffRunner());
  const updateResource = useRef<Update | null>(null);
  const updateOperationInFlight = useRef(false);
  const updateDownloadBytes = useRef(0);
  const autoUpdateCheckAttempted = useRef(false);

  useEffect(() => {
    let disposed = false;
    void invoke<AppSettings>("get_app_settings")
      .then((settings) => {
        if (disposed) return;
        setAppSettings(settings);
        setAppSettingsLoaded(true);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setSettingsBootstrapError(
          error instanceof Error ? error.message : String(error),
        );
        setAppSettingsLoaded(true);
      });
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    let disposed = false;
    if (!isTauri()) {
      setUpdaterConfigured(false);
      setUpdateStatus("unavailable");
      setUpdateError("Updates can only be checked from the FluxNet desktop application.");
      return () => { disposed = true; };
    }

    void getVersion()
      .then((version) => {
        if (!disposed) setInstalledVersion(version);
      })
      .catch((error: unknown) => {
        if (!disposed) {
          setUpdateError(`Could not read the installed FluxNet version: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    void invoke<boolean>("is_updater_configured")
      .then((configured) => {
        if (disposed) return;
        setUpdaterConfigured(configured);
        setUpdateStatus(configured ? "idle" : "unavailable");
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setUpdaterConfigured(false);
        setUpdateStatus("failed");
        setUpdateError(`Could not read the updater configuration: ${error instanceof Error ? error.message : String(error)}`);
      });

    return () => { disposed = true; };
  }, []);

  const checkForUpdates = useCallback(async () => {
    if (!isTauri() || updaterConfigured !== true || updateOperationInFlight.current) return;
    updateOperationInFlight.current = true;
    setUpdateStatus("checking");
    setUpdateError(null);
    try {
      const update = await check({ timeout: 30_000 });
      const previousUpdate = updateResource.current;
      if (previousUpdate) {
        try {
          await previousUpdate.close();
        } catch (closeError) {
          console.error("Could not release the previous updater response:", closeError);
        }
      }
      updateResource.current = update;
      setAvailableUpdate(update);
      setUpdateDownloaded(false);
      setDownloadedBytes(0);
      setUpdateContentLength(null);
      setUpdateStatus(update ? "available" : "up-to-date");
    } catch (error) {
      setUpdateStatus("failed");
      setUpdateError(`Could not check for updates: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      updateOperationInFlight.current = false;
    }
  }, [updaterConfigured]);

  useEffect(() => {
    if (!appSettingsLoaded || updaterConfigured === null || autoUpdateCheckAttempted.current) return;
    autoUpdateCheckAttempted.current = true;
    if (appSettings.autoCheckUpdates && updaterConfigured) void checkForUpdates();
  }, [appSettings.autoCheckUpdates, appSettingsLoaded, checkForUpdates, updaterConfigured]);

  const downloadUpdate = useCallback(async () => {
    const update = updateResource.current;
    if (!update || updateOperationInFlight.current) return;
    if (!window.confirm(
      `Download FluxNet ${update.version}? FluxNet will ask again before installation. Installing will close the application and may interrupt its active downloads.`,
    )) return;

    updateOperationInFlight.current = true;
    updateDownloadBytes.current = 0;
    setDownloadedBytes(0);
    setUpdateContentLength(null);
    setUpdateError(null);
    setUpdateStatus("downloading");
    try {
      await update.download((event) => {
        if (event.event === "Started") {
          setUpdateContentLength(event.data.contentLength ?? null);
        } else if (event.event === "Progress") {
          updateDownloadBytes.current += event.data.chunkLength;
          setDownloadedBytes(updateDownloadBytes.current);
        }
      }, { timeout: 60_000 });
      setUpdateDownloaded(true);
      setUpdateStatus("downloaded");
    } catch (error) {
      setUpdateStatus("failed");
      setUpdateError(`Could not download the update: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      updateOperationInFlight.current = false;
    }
  }, []);

  const installUpdate = useCallback(async () => {
    const update = updateResource.current;
    if (!update || !updateDownloaded || updateOperationInFlight.current) return;
    updateOperationInFlight.current = true;
    setUpdateError(null);
    try {
      const downloads = await invoke<DownloadEntry[]>("get_downloads");
      const activeCount = downloads.filter((entry) => ["queued", "downloading", "paused"].includes(entry.status)).length;
      const transferWarning = activeCount
        ? `${activeCount} queued, downloading, or paused FluxNet download${activeCount === 1 ? "" : "s"} may be interrupted.`
        : "FluxNet will close while the update installs.";
      if (!window.confirm(`Install FluxNet ${update.version} and restart the application? ${transferWarning}`)) return;
      setUpdateStatus("installing");
      await update.install({ restartAfterInstall: true });
      setUpdateStatus("restart-required");
    } catch (error) {
      setUpdateStatus("failed");
      setUpdateError(`Could not install the update: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      updateOperationInFlight.current = false;
    }
  }, [updateDownloaded]);

  const restartApplication = useCallback(async () => {
    if (!window.confirm("Restart FluxNet now?")) return;
    try {
      await relaunch();
    } catch (error) {
      setUpdateStatus("failed");
      setUpdateError(`The update was installed, but FluxNet could not restart: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const systemTheme = window.matchMedia("(prefers-color-scheme: light)");
    const applyTheme = () => {
      root.dataset.theme = appSettings.theme;
      root.dataset.colorScheme = appSettings.theme === "system"
        ? (systemTheme.matches ? "light" : "dark")
        : appSettings.theme;
    };

    applyTheme();
    systemTheme.addEventListener("change", applyTheme);
    return () => systemTheme.removeEventListener("change", applyTheme);
  }, [appSettings.theme]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen("navigate-to-download-manager", () => navigateTo("Downloads"))
      .then((stopListening) => {
        if (disposed) stopListening();
        else unlisten = stopListening;
      })
      .catch((listenError: unknown) => {
        console.error("Could not listen for tray Download Manager navigation:", listenError);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<BrowserMediaPayload & { handoffId?: string | null; fallbackUrl?: string | null; videoOnly?: boolean; cookieToken?: string | null; desiredQuality?: string | null }>("browser-download-handoff", async (event) => {
      const resource = event.payload;
      await runBrowserHandoff.current(resource, async () => {
        setBrowserHandoffError(null);
        const loginState = appSettings.useBrowserLoginForDownloads ? "ON" : "OFF";
        const cookiePresence = resource.cookieToken ? "present" : "absent";
        const receivedAt = new Date().toLocaleTimeString();
        setBrowserHandoffNotice(
          `Handoff received (${receivedAt}): ${resource.url} · format: ${resource.mediaType} · browser login: ${loginState} · cookies: ${cookiePresence}`,
        );
        navigateTo("Downloads");
        try {
          const downloads = await invoke<DownloadEntry[]>("get_downloads");
          const existing = downloads.find((entry) => entry.url === resource.url
            && ["queued", "downloading", "paused"].includes(entry.status));
          if (existing) {
            await invoke<void>("prepare_browser_download_dialog").catch(() => {});
            navigateTo("Downloads");
            return true;
          }

          // Website-video handoff: route the page URL through yt-dlp discovery (discover_in_workspace)
          // so muxed formats or split bestvideo+bestaudio (Part 6 LGPL FFmpeg merge) produce a complete .mp4 with audio.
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
              const selectionKey = resolveDefaultWebsiteSelection(
                discovered,
                resource.desiredQuality,
                appSettings.preferredQuality ?? null,
              );
              const ext = resolveWebsiteContainerExtension(discovered, selectionKey) ?? "mp4";
              const suggestedFilename = await invoke<string>("get_download_filename", {
                url: resource.url,
                pageTitle: discovered.title || resource.pageTitle,
                pageDomain: resource.pageDomain,
                mediaType: ext,
                preferredFilename: resource.filename,
                directory: appSettings.defaultDownloadDirectory,
              });
              await invoke<void>("prepare_browser_download_dialog");
              navigateTo("Downloads");
              const isAudio = ["mp3", "m4a", "opus", "flac", "wav"].includes(ext);
              setPendingFileInfo({
                kind: "website",
                url: resource.url,
                filename: replaceMediaPathExtension(suggestedFilename, ext),
                mimeType: isAudio ? `audio/${ext === "mp3" ? "mpeg" : ext}` : `video/${ext}`,
                fileSizeBytes: resolveWebsiteEstimatedFileSize(discovered, selectionKey),
                websiteCatalog: discovered,
                websiteFormatSelection: selectionKey,
                cookieToken: resource.cookieToken ?? null,
              });
              return true;
            }

            // If yt-dlp discovery failed (e.g. login-gated or no audio found) and we have a detected
            // video-only fallback stream, report clearly AND open Download File Info for the video-only stream.
            if (resource.fallbackUrl) {
              setBrowserHandoffError(
                `yt-dlp could not retrieve audio for this URL (${discoverErrorMessage ?? "no audio stream available"}). Offering the detected video-only stream instead.`,
              );
              const suggestedFilename = await invoke<string>("get_download_filename", {
                url: resource.fallbackUrl,
                pageTitle: resource.pageTitle,
                pageDomain: resource.pageDomain,
                mediaType: "mp4",
                preferredFilename: resource.filename,
                directory: appSettings.defaultDownloadDirectory,
              });
              await invoke<void>("prepare_browser_download_dialog");
              navigateTo("Downloads");
              setPendingFileInfo({
                kind: "direct",
                url: resource.fallbackUrl,
                filename: suggestedFilename,
                mimeType: "video/mp4",
                hlsPlaylist: null,
              });
              return true;
            }

            setBrowserHandoffError(
              formatWebsiteDiscoveryError(
                discoverErrorMessage,
                appSettings.useBrowserLoginForDownloads,
                cookiePresence,
              ),
            );
            await invoke<void>("prepare_browser_download_dialog").catch(() => {});
            navigateTo("Downloads");
            return false;
          }

          const effectiveMediaType = resource.mediaType === "video-only" ? "mp4" : resource.mediaType;
          const suggestedFilename = await invoke<string>("get_download_filename", {
            url: resource.url,
            pageTitle: resource.pageTitle,
            pageDomain: resource.pageDomain,
            mediaType: effectiveMediaType,
            preferredFilename: resource.filename,
            directory: appSettings.defaultDownloadDirectory,
          });
          await invoke<void>("prepare_browser_download_dialog");
          navigateTo("Downloads");
          setPendingFileInfo({
            kind: "direct",
            url: resource.url,
            filename: suggestedFilename,
            mimeType: resource.mimeType ?? null,
            fileSizeBytes: resource.totalBytes ?? resource.observedBytes ?? null,
            hlsPlaylist: resource.hlsPlaylist ?? null,
          });
          return true;
        } catch (handoffError) {
          const detail = handoffError instanceof Error ? handoffError.message : String(handoffError);
          console.error("Could not queue the accepted browser download:", handoffError);
          setBrowserHandoffError(`FluxNet could not queue this item (${detail}). Your original browser download continues.`);
          navigateTo("Downloads");
          return false;
        }
      });
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch((listenError: unknown) => {
      console.error("Could not listen for accepted browser downloads:", listenError);
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [appSettings.defaultDownloadDirectory, appSettings.useBrowserLoginForDownloads]);

  const startBdixAnalysis = useCallback(async () => {
    setIsBdixRunning(true);
    setBdixResult(null);
    setBdixError(null);
    setBdixWasStopped(false);
    try {
      const result = await invoke<BdixAnalysisResult>("analyze_bdix_target", {
        hostname: bdixTarget,
        probeCount: bdixProbeCount,
        timeoutMs: bdixTimeoutMs,
      });
      setBdixResult(result);
    } catch (analysisFailure) {
      const message = analysisFailure instanceof Error ? analysisFailure.message : String(analysisFailure);
      if (message.includes("stopped by user")) {
        setBdixWasStopped(true);
      } else {
        setBdixError(message);
      }
    } finally {
      setIsBdixRunning(false);
    }
  }, [bdixProbeCount, bdixTarget, bdixTimeoutMs]);

  const stopBdixAnalysis = useCallback(async () => {
    try {
      await invoke("cancel_bdix_analysis");
      setBdixError(null);
    } catch (cancelFailure) {
      setBdixError(
        cancelFailure instanceof Error ? cancelFailure.message : String(cancelFailure),
      );
    }
  }, []);

  const clearBdixResults = useCallback(() => {
    setBdixResult(null);
    setBdixError(null);
    setBdixWasStopped(false);
  }, []);

  useEffect(() => {
    if (bdixServerList.error) return;
    try {
      localStorage.setItem("fluxnet.bdix-servers", JSON.stringify(bdixServerList.servers));
    } catch (storageFailure) {
      setBdixServerList((current) => ({
        ...current,
        error: `Could not save BDIX server entries: ${storageFailure instanceof Error ? storageFailure.message : String(storageFailure)}`,
      }));
    }
  }, [bdixServerList]);

  const refreshInterfaces = useCallback(async (showLoading = true) => {
    if (interfaceRefreshInFlight.current) return;
    interfaceRefreshInFlight.current = true;
    if (showLoading) setIsLoading(true);
    setError(null);
    try {
      const result = await invoke<NetworkInterface[]>("get_network_interfaces");
      setInterfaces(result);
    } catch (scanError) {
      setError(scanError instanceof Error ? scanError.message : String(scanError));
    } finally {
      if (showLoading) setIsLoading(false);
      interfaceRefreshInFlight.current = false;
    }
  }, []);

  const testConnection = useCallback(async () => {
    setIsDiagnosticLoading(true);
    setDiagnosticError(null);
    setDiagnostic(null);
    try {
      const result = await invoke<ConnectivityDiagnostic>("test_connectivity", {
        hostname: diagnosticHostname,
      });
      setDiagnostic(result);
    } catch (diagnosticFailure) {
      setDiagnosticError(
        diagnosticFailure instanceof Error ? diagnosticFailure.message : String(diagnosticFailure),
      );
    } finally {
      setIsDiagnosticLoading(false);
    }
  }, [diagnosticHostname]);

  const startSpeedTest = useCallback(async () => {
    speedTestStartedAt.current = Date.now();
    setIsSpeedTestRunning(true);
    setSpeedTestProgress(null);
    setSpeedTestElapsedMs(0);
    setSpeedTestResult(null);
    setSpeedTestError(null);
    setSpeedTestWasStopped(false);
    try {
      const result = await invoke<SpeedTestResult>("run_speed_test", {
        provider: speedTestProvider,
        endpoint: speedEndpoint,
      });
      setSpeedTestResult(result);
      setSpeedTestElapsedMs(result.elapsedMs);
    } catch (testFailure) {
      const message = testFailure instanceof Error ? testFailure.message : String(testFailure);
      if (message.includes("stopped by user")) {
        setSpeedTestWasStopped(true);
      } else {
        setSpeedTestError(message);
      }
    } finally {
      setIsSpeedTestRunning(false);
      speedTestStartedAt.current = null;
    }
  }, [speedEndpoint, speedTestProvider]);

  const stopSpeedTest = useCallback(async () => {
    try {
      await invoke("cancel_speed_test");
      setSpeedTestError(null);
    } catch (cancelFailure) {
      setSpeedTestError(
        cancelFailure instanceof Error ? cancelFailure.message : String(cancelFailure),
      );
    }
  }, []);

  const updateSpeedTestProgress = useCallback((progress: SpeedTestProgress) => {
    setSpeedTestProgress(progress);
    setSpeedTestElapsedMs(progress.elapsedMs);
  }, []);

  const reportProgressError = useCallback((message: string) => {
    setSpeedTestError(message);
  }, []);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void invoke<DownloadEntry[]>("get_downloads")
      .then((initial) => {
        if (!active) return;
        const map: Record<string, DownloadEntry> = {};
        const statuses: Record<string, DownloadEntry["status"]> = {};
        for (const item of initial) {
          map[item.id] = item;
          statuses[item.id] = item.status;
        }
        previousDownloadStatusesRef.current = statuses;
        setLiveDownloads(map);
      })
      .catch(() => {});
    void listen<DownloadEntry>("download-manager-update", (event) => {
      const incoming = event.payload;
      const prevStatus = previousDownloadStatusesRef.current[incoming.id];
      previousDownloadStatusesRef.current[incoming.id] = incoming.status;
      setLiveDownloads((current) => {
        const existing = current[incoming.id];
        if (existing && existing.updatedAtMs > incoming.updatedAtMs) return current;
        return { ...current, [incoming.id]: incoming };
      });
      if (incoming.status === "completed" && prevStatus !== "completed") {
        const trackedInMain = progressDialogIdRef.current === incoming.id;
        if (trackedInMain) {
          setProgressDialogId(null);
          if (showCompleteDialogRef.current) {
            setCompletedDialogEntry(incoming);
          }
        }
      }
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const persistAppSettingsPatch = useCallback(async (patch: Partial<AppSettings>) => {
    const next: AppSettings = { ...appSettings, ...patch };
    setAppSettings(next);
    await invoke("save_app_settings", { value: next });
  }, [appSettings]);

  const handleRememberCategoryPath = useCallback(async (category: DownloadCategory, directory: string) => {
    const nextDirs = { ...(appSettings.categoryDownloadDirectories ?? {}), [category]: directory };
    await persistAppSettingsPatch({ categoryDownloadDirectories: nextDirs });
  }, [appSettings.categoryDownloadDirectories, persistAppSettingsPatch]);

  const handleDontShowCompleteAgain = useCallback(async (dontShowAgain: boolean) => {
    await persistAppSettingsPatch({ showDownloadCompleteDialog: !dontShowAgain });
  }, [persistAppSettingsPatch]);

  const handleFileInfoSubmit = useCallback(async (mode: "start" | "later", destination: string) => {
    if (!pendingFileInfo) return;
    const req = pendingFileInfo;
    let created: DownloadEntry;
    if (req.kind === "website" && req.websiteCatalog) {
      const resolvedSelection = resolveDefaultWebsiteSelection(
        req.websiteCatalog,
        req.websiteFormatSelection,
        appSettings.preferredQuality ?? null,
      );
      const expectedExtension = resolveWebsiteContainerExtension(
        req.websiteCatalog,
        resolvedSelection,
      ) ?? "mp4";
      const validated = validateWebsiteDestinationPath(destination, expectedExtension);
      if (!validated.ok) {
        throw new Error(validated.error);
      }
      if (appSettings.preferredQuality !== "always-ask") {
        void invoke<string | null>("remember_preferred_quality", { quality: resolvedSelection })
          .then((saved) => {
            if (saved) setAppSettings((cur) => ({ ...cur, preferredQuality: saved }));
          })
          .catch(() => {});
      }
      created = await invoke<DownloadEntry>("start_website_download", {
        url: req.url,
        destination: validated.destination,
        catalog: req.websiteCatalog,
        selection: buildWebsiteFormatSelection(resolvedSelection),
        cookieToken: req.cookieToken ?? null,
      });
    } else {
      created = await invoke<DownloadEntry>("start_download", {
        url: req.url,
        destination,
        hlsPlaylist: req.hlsPlaylist ?? null,
      });
    }
    previousDownloadStatusesRef.current[created.id] = created.status;
    setLiveDownloads((current) => ({ ...current, [created.id]: created }));
    setPendingFileInfo(null);
    req.onQueued?.(created);
    if (mode === "start") {
      setProgressDialogId(created.id);
    } else {
      // Download later: attempt to pause once worker starts (or leave queued if slots are full)
      window.setTimeout(() => {
        void invoke("pause_download", { id: created.id }).catch(() => {});
      }, 150);
    }
  }, [pendingFileInfo]);

  useEffect(() => {
    void refreshInterfaces();
  }, [refreshInterfaces]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let active = true;
    void listen<QualityMonitorUpdate>("network-monitor-update", (event) => {
      setNetworkTelemetry(event.payload);
      setInterfaces(event.payload.interfaces);
      setError(event.payload.interfaceError);
      setIsLoading(false);
    }).then((stopListening) => {
      if (active) unlisten = stopListening;
      else stopListening();
    }).catch((listenError: unknown) => {
      console.error("Could not subscribe to shared network telemetry:", listenError);
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!isSpeedTestRunning) return;
    const timer = window.setInterval(() => {
      if (speedTestStartedAt.current !== null) {
        setSpeedTestElapsedMs(Date.now() - speedTestStartedAt.current);
      }
    }, 100);
    return () => window.clearInterval(timer);
  }, [isSpeedTestRunning]);

  const interfaceSummary = isLoading
    ? "Scanning Windows adapters"
    : error
      ? "Detection unavailable"
      : `${interfaces?.length ?? 0} interface${interfaces?.length === 1 ? "" : "s"} detected`;

  return (
    <div className="app-shell">
      <Sidebar
        activePage={activePage}
        onNavigate={navigateTo}
        interfaceSummary={interfaceSummary}
        navigationDisabled={isSpeedTestRunning || isBdixRunning}
        installedVersion={installedVersion}
      />
      <main className="main-content">
        {browserHandoffNotice && (
          <div className="download-feedback is-success" role="status">
            {browserHandoffNotice}
            <button type="button" className="secondary-button" onClick={() => setBrowserHandoffNotice(null)}>Dismiss</button>
          </div>
        )}
        {browserHandoffError && (
          <div className="download-feedback is-error" role="alert">
            {browserHandoffError}
            <button type="button" className="secondary-button" onClick={() => setBrowserHandoffError(null)}>Dismiss</button>
          </div>
        )}
        {showTrayNotice && (
          <div className="tray-first-use-notice" role="status">
            <div>
              <strong>FluxNet stays available in the system tray.</strong>
              <span>Closing this window hides FluxNet; it does not exit the app. Use the tray menu’s “Exit FluxNet” action to stop monitoring and quit.</span>
            </div>
            <button
              className="secondary-button"
              type="button"
              onClick={() => {
                localStorage.setItem("fluxnet.tray-notice-dismissed", "true");
                setShowTrayNotice(false);
              }}
            >
              Got it
            </button>
          </div>
        )}
        {activePage === "Downloads" ? (
          <DownloadManagerPage
            defaultDownloadDirectory={appSettings.defaultDownloadDirectory}
            onOpenFileInfoDialog={(req) => setPendingFileInfo(req)}
            onOpenProgressDialog={(id) => setProgressDialogId(id)}
          />
        ) : activePage === "Network" ? (
          <div className="network-shell">
            <header className="network-header">
              <h1>Network</h1>
              <div className="network-tabs" role="tablist" aria-label="Network sections">
                <button
                  type="button"
                  role="tab"
                  aria-selected={networkTab === "overview"}
                  className={`network-tab-btn${networkTab === "overview" ? " active" : ""}`}
                  disabled={isSpeedTestRunning || isBdixRunning}
                  onClick={() => setNetworkTab("overview")}
                >
                  <Network size={16} strokeWidth={1.75} aria-hidden="true" />
                  Overview
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={networkTab === "bdix"}
                  className={`network-tab-btn${networkTab === "bdix" ? " active" : ""}`}
                  disabled={isSpeedTestRunning || isBdixRunning}
                  onClick={() => setNetworkTab("bdix")}
                >
                  <TrendingUp size={16} strokeWidth={1.75} aria-hidden="true" />
                  BDIX
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={networkTab === "monitoring"}
                  className={`network-tab-btn${networkTab === "monitoring" ? " active" : ""}`}
                  disabled={isSpeedTestRunning || isBdixRunning}
                  onClick={() => setNetworkTab("monitoring")}
                >
                  <Activity size={16} strokeWidth={1.75} aria-hidden="true" />
                  Monitoring
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={networkTab === "speedtest"}
                  className={`network-tab-btn${networkTab === "speedtest" ? " active" : ""}`}
                  disabled={isSpeedTestRunning || isBdixRunning}
                  onClick={() => setNetworkTab("speedtest")}
                >
                  <Gauge size={16} strokeWidth={1.75} aria-hidden="true" />
                  Speed Test
                </button>
              </div>
            </header>

            {networkTab === "overview" ? (
              <>
                <NetworkInterfacesPage
                  interfaces={interfaces}
                  isLoading={isLoading}
                  error={error}
                  onRefresh={() => void refreshInterfaces()}
                />
                <DiagnosticPanel
                  hostname={diagnosticHostname}
                  onHostnameChange={setDiagnosticHostname}
                  diagnostic={diagnostic}
                  isLoading={isDiagnosticLoading}
                  error={diagnosticError}
                  onTest={() => void testConnection()}
                />
              </>
            ) : networkTab === "bdix" ? (
              <BdixAnalysisPage
                target={bdixTarget}
                onTargetChange={setBdixTarget}
                probeCount={bdixProbeCount}
                onProbeCountChange={setBdixProbeCount}
                timeoutMs={bdixTimeoutMs}
                onTimeoutChange={setBdixTimeoutMs}
                result={bdixResult}
                isRunning={isBdixRunning}
                error={bdixError}
                wasStopped={bdixWasStopped}
                onStart={() => void startBdixAnalysis()}
                onStop={() => void stopBdixAnalysis()}
                onClear={clearBdixResults}
                servers={bdixServerList.servers}
                onServersChange={(servers) => setBdixServerList({ servers, error: null })}
                storageError={bdixServerList.error}
                onStorageError={(storageError) => setBdixServerList((current) => ({ ...current, error: storageError }))}
              />
            ) : networkTab === "monitoring" ? (
              <NetworkQualityPage
                onAppSettingsChange={setAppSettings}
              />
            ) : (
              <SpeedTestPage
                provider={speedTestProvider}
                onProviderChange={(provider) => {
                  setSpeedTestProvider(provider);
                  setTrustedEndpoint(false);
                  setSpeedTestResult(null);
                  setSpeedTestError(null);
                  setSpeedTestWasStopped(false);
                }}
                endpoint={speedEndpoint}
                onEndpointChange={setSpeedEndpoint}
                trustedEndpoint={trustedEndpoint}
                onTrustedEndpointChange={setTrustedEndpoint}
                isRunning={isSpeedTestRunning}
                progress={speedTestProgress}
                elapsedMs={speedTestElapsedMs}
                result={speedTestResult}
                error={speedTestError}
                wasStopped={speedTestWasStopped}
                onStart={() => void startSpeedTest()}
                onStop={() => void stopSpeedTest()}
                onProgress={updateSpeedTestProgress}
                onProgressError={reportProgressError}
              />
            )}
          </div>
        ) : (
          <SettingsPage
            settings={appSettings}
            onSettingsChange={setAppSettings}
            settingsLoaded={appSettingsLoaded}
            loadError={settingsBootstrapError}
            updaterConfigured={updaterConfigured}
            installedVersion={installedVersion}
            updateStatus={updateStatus}
            updateError={updateError}
            availableUpdate={availableUpdate}
            updateDownloaded={updateDownloaded}
            downloadedBytes={downloadedBytes}
            updateContentLength={updateContentLength}
            onCheckForUpdates={() => void checkForUpdates()}
            onDownloadUpdate={() => void downloadUpdate()}
            onInstallUpdate={() => void installUpdate()}
            onRestartApplication={() => void restartApplication()}
          />
        )}
      </main>
      {pendingFileInfo && (
        <DownloadFileInfoDialog
          request={pendingFileInfo}
          defaultDownloadDirectory={appSettings.defaultDownloadDirectory}
          categoryDirectories={appSettings.categoryDownloadDirectories ?? {}}
          preferredQuality={appSettings.preferredQuality ?? null}
          sortDownloadsIntoFolders={Boolean(appSettings.sortDownloadsIntoFolders)}
          autoSortSuggestionShown={Boolean(appSettings.autoSortSuggestionShown)}
          onAutoSortSuggestionDecision={async (enableAutoSort) => {
            setAppSettings((cur) => ({
              ...cur,
              autoSortSuggestionShown: true,
              sortDownloadsIntoFolders: enableAutoSort ? true : cur.sortDownloadsIntoFolders,
            }));
            await invoke("record_auto_sort_suggestion", { enableAutoSort }).catch(() => {});
          }}
          onRememberCategoryPath={handleRememberCategoryPath}
          onChangeWebsiteFormat={(nextKey) => {
            if (appSettings.preferredQuality !== "always-ask") {
              void invoke<string | null>("remember_preferred_quality", { quality: nextKey })
                .then((saved) => {
                  if (saved) setAppSettings((cur) => ({ ...cur, preferredQuality: saved }));
                })
                .catch(() => {});
            }
            setPendingFileInfo((current) => {
              if (!current || !current.websiteCatalog) return current;
              const ext = resolveWebsiteContainerExtension(current.websiteCatalog, nextKey) ?? "mp4";
              const nextSize = resolveWebsiteEstimatedFileSize(current.websiteCatalog, nextKey);
              const nextFilename = replaceMediaPathExtension(current.filename, ext);
              const isAudio = ["mp3", "m4a", "opus", "flac", "wav"].includes(ext);
              return {
                ...current,
                filename: nextFilename,
                mimeType: isAudio ? `audio/${ext === "mp3" ? "mpeg" : ext}` : `video/${ext}`,
                fileSizeBytes: nextSize,
                websiteFormatSelection: nextKey,
              };
            });
          }}
          onStartDownload={(dest) => handleFileInfoSubmit("start", dest)}
          onDownloadLater={(dest) => handleFileInfoSubmit("later", dest)}
          onCancel={() => {
            pendingFileInfo.onDismissed?.();
            setPendingFileInfo(null);
          }}
        />
      )}
      {progressDialogId && liveDownloads[progressDialogId] && (
        <DownloadProgressDialog
          entry={liveDownloads[progressDialogId]}
          onPause={(id) => invoke("pause_download", { id })}
          onResume={(id) => invoke("resume_download", { id })}
          onCancelDownload={(id) => invoke("cancel_download", { id })}
          onClose={() => setProgressDialogId(null)}
        />
      )}
      {completedDialogEntry && (
        <DownloadCompleteDialog
          entry={completedDialogEntry}
          onDontShowAgainChange={handleDontShowCompleteAgain}
          onClose={() => setCompletedDialogEntry(null)}
        />
      )}
    </div>
  );
}

export default App;
