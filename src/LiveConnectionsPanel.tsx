import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  filterLiveConnections,
  sortLiveConnections,
  type LiveConnectionRow,
  type LiveConnectionSortKey,
  type LiveConnectionsSnapshot,
} from "./liveConnections.mjs";

const POLL_INTERVAL_MS = 2000;
const NEW_ROW_HIGHLIGHT_MS = 1500;

export function LiveConnectionsPanel() {
  const [snapshot, setSnapshot] = useState<LiveConnectionsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [sortKey, setSortKey] = useState<LiveConnectionSortKey>("state");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [highlightedIds, setHighlightedIds] = useState<Set<string>>(() => new Set());

  const prevIdsRef = useRef<Set<string> | null>(null);
  const inFlightRef = useRef(false);
  const highlightTimersRef = useRef<number[]>([]);

  const fetchConnections = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const next = await invoke<LiveConnectionsSnapshot>("get_live_connections");
      const nextIds = new Set(next.connections.map((row) => row.id));
      if (prevIdsRef.current !== null) {
        const newlyAdded: string[] = [];
        for (const id of nextIds) {
          if (!prevIdsRef.current.has(id)) {
            newlyAdded.push(id);
          }
        }
        if (newlyAdded.length > 0) {
          setHighlightedIds((prev) => {
            const merged = new Set(prev);
            for (const id of newlyAdded) merged.add(id);
            return merged;
          });
          const timerId = window.setTimeout(() => {
            setHighlightedIds((prev) => {
              const updated = new Set(prev);
              for (const id of newlyAdded) updated.delete(id);
              return updated;
            });
          }, NEW_ROW_HIGHLIGHT_MS);
          highlightTimersRef.current.push(timerId);
        }
      }
      prevIdsRef.current = nextIds;
      setSnapshot(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchConnections();
    return () => {
      for (const timerId of highlightTimersRef.current) {
        window.clearTimeout(timerId);
      }
      highlightTimersRef.current = [];
    };
  }, [fetchConnections]);

  useEffect(() => {
    if (paused) return;
    let intervalId: number | null = null;

    const startPolling = () => {
      if (intervalId !== null || document.visibilityState !== "visible") return;
      intervalId = window.setInterval(() => {
        if (document.visibilityState === "visible") {
          void fetchConnections();
        }
      }, POLL_INTERVAL_MS);
    };

    const stopPolling = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void fetchConnections();
        startPolling();
      } else {
        stopPolling();
      }
    };

    startPolling();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stopPolling();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [paused, fetchConnections]);

  const handleSort = (column: LiveConnectionSortKey) => {
    if (sortKey === column) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(column);
      setSortDir("asc");
    }
  };

  const visibleRows: LiveConnectionRow[] = useMemo(() => {
    const filtered = filterLiveConnections(snapshot?.connections ?? [], searchQuery);
    return sortLiveConnections(filtered, sortKey, sortDir);
  }, [snapshot, searchQuery, sortKey, sortDir]);

  const sortIndicator = (col: LiveConnectionSortKey) =>
    sortKey === col ? (sortDir === "asc" ? " ▲" : " ▼") : "";

  const formatHostnameCell = (row: LiveConnectionRow) => {
    if (row.remoteHostname) return row.remoteHostname;
    if (!row.remoteAddress || row.remoteAddress === "*" || row.remoteAddress === "0.0.0.0" || row.remoteAddress === "::") {
      return "—";
    }
    return row.remoteAddress;
  };

  return (
    <section className="panel live-connections-panel" aria-label="Live network connections">
      <div className="panel-heading live-connections-heading">
        <div>
          <div className="eyebrow">WINDOWS TCP / UDP TABLE · NO DRIVER · NO ADMIN</div>
          <h2>Live Connections</h2>
        </div>
        <div className="live-connections-controls">
          <input
            type="search"
            className="fn-input live-connections-search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.currentTarget.value)}
            placeholder="Filter by process, PID, IP, host, port…"
            aria-label="Filter live connections"
          />
          <button
            className="secondary-button"
            type="button"
            onClick={() => setPaused((prev) => !prev)}
          >
            {paused ? "Resume" : "Pause"}
          </button>
          <button
            className="secondary-button"
            type="button"
            onClick={() => void fetchConnections()}
          >
            Refresh
          </button>
        </div>
      </div>

      <div className="live-connections-summary">
        <div>
          <span>Total connections</span>
          <strong>{snapshot?.totalConnections ?? 0}</strong>
        </div>
        <div>
          <span>Distinct processes</span>
          <strong>{snapshot?.distinctProcesses ?? 0}</strong>
        </div>
        <div>
          <span>Distinct remote hosts</span>
          <strong>{snapshot?.distinctRemoteHosts ?? 0}</strong>
        </div>
        <div>
          <span>Auto-refresh</span>
          <strong className={paused ? "is-paused" : "is-live"}>
            {paused ? "Paused" : "Every 2s"}
          </strong>
        </div>
      </div>

      {error && (
        <div className="interface-error" role="alert">
          {error}
        </div>
      )}

      <div className="live-connections-table-wrap">
        <table className="live-connections-table">
          <colgroup>
            <col className="live-col-process" />
            <col className="live-col-protocol" />
            <col className="live-col-local" />
            <col className="live-col-remote" />
            <col className="live-col-host" />
            <col className="live-col-state" />
          </colgroup>
          <thead>
            <tr>
              <th>
                <button type="button" className="live-sort-btn" onClick={() => handleSort("process")}>
                  Process{sortIndicator("process")}
                </button>
              </th>
              <th>
                <button type="button" className="live-sort-btn" onClick={() => handleSort("protocol")}>
                  Protocol{sortIndicator("protocol")}
                </button>
              </th>
              <th>
                <button type="button" className="live-sort-btn" onClick={() => handleSort("local")}>
                  Local{sortIndicator("local")}
                </button>
              </th>
              <th>
                <button type="button" className="live-sort-btn" onClick={() => handleSort("remote")}>
                  Remote{sortIndicator("remote")}
                </button>
              </th>
              <th>
                <button type="button" className="live-sort-btn" onClick={() => handleSort("hostname")}>
                  Remote Hostname{sortIndicator("hostname")}
                </button>
              </th>
              <th>
                <button type="button" className="live-sort-btn" onClick={() => handleSort("state")}>
                  State{sortIndicator("state")}
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {loading && !snapshot ? (
              <tr>
                <td colSpan={6} className="live-connections-empty">
                  Reading active TCP and UDP connections…
                </td>
              </tr>
            ) : visibleRows.length === 0 ? (
              <tr>
                <td colSpan={6} className="live-connections-empty">
                  {searchQuery.trim()
                    ? `No connections match "${searchQuery.trim()}".`
                    : "No active connections reported."}
                </td>
              </tr>
            ) : (
              visibleRows.map((row) => (
                <tr
                  key={row.id}
                  className={highlightedIds.has(row.id) ? "is-newly-appeared" : undefined}
                >
                  <td title={row.processPath ?? `${row.processName} (PID ${row.pid})`}>
                    <div className="live-proc-cell">
                      <span className="live-proc-name">{row.processName}</span>
                      <span className="live-proc-pid">PID {row.pid}</span>
                    </div>
                  </td>
                  <td>
                    <span className={`live-proto-badge is-${row.protocol.toLowerCase()}`}>
                      {row.protocol}
                    </span>
                  </td>
                  <td className="live-mono" title={row.localEndpoint}>{row.localEndpoint}</td>
                  <td className="live-mono" title={row.remoteEndpoint}>{row.remoteEndpoint}</td>
                  <td className="live-host" title={row.remoteHostname ?? row.remoteAddress}>
                    {formatHostnameCell(row)}
                  </td>
                  <td>
                    <span className={`live-state-badge is-${row.state.toLowerCase()}`}>
                      {row.state}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
