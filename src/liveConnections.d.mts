export type LiveConnectionRow = {
  id: string;
  pid: number;
  processName: string;
  processPath: string | null;
  protocol: string;
  localAddress: string;
  localPort: number;
  localEndpoint: string;
  remoteAddress: string;
  remotePort: number;
  remoteEndpoint: string;
  remoteHostname: string | null;
  state: string;
};

export type LiveConnectionsSnapshot = {
  connections: LiveConnectionRow[];
  totalConnections: number;
  distinctProcesses: number;
  distinctRemoteHosts: number;
  capturedAtMs: number;
};

export type LiveConnectionSortKey =
  | "process"
  | "protocol"
  | "local"
  | "remote"
  | "hostname"
  | "state";

export function filterLiveConnections(
  rows: LiveConnectionRow[],
  rawQuery: string,
): LiveConnectionRow[];

export function sortLiveConnections(
  rows: LiveConnectionRow[],
  sortKey: LiveConnectionSortKey,
  sortDir?: "asc" | "desc",
): LiveConnectionRow[];
