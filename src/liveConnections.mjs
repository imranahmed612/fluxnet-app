export function filterLiveConnections(rows, rawQuery) {
  if (!Array.isArray(rows)) return [];
  const query = typeof rawQuery === "string" ? rawQuery.trim().toLowerCase() : "";
  if (!query) return rows;
  return rows.filter((row) => {
    if (!row || typeof row !== "object") return false;
    return (
      String(row.processName || "").toLowerCase().includes(query)
      || String(row.pid ?? "").includes(query)
      || String(row.protocol || "").toLowerCase().includes(query)
      || String(row.localEndpoint || "").toLowerCase().includes(query)
      || String(row.remoteEndpoint || "").toLowerCase().includes(query)
      || String(row.remoteHostname || "").toLowerCase().includes(query)
      || String(row.state || "").toLowerCase().includes(query)
    );
  });
}

export function sortLiveConnections(rows, sortKey, sortDir = "asc") {
  if (!Array.isArray(rows)) return [];
  const dir = sortDir === "desc" ? -1 : 1;
  return [...rows].sort((a, b) => {
    let cmp = 0;
    switch (sortKey) {
      case "process":
        cmp = String(a.processName || "").localeCompare(String(b.processName || ""), undefined, { sensitivity: "base" });
        if (cmp === 0) cmp = (a.pid || 0) - (b.pid || 0);
        break;
      case "protocol":
        cmp = String(a.protocol || "").localeCompare(String(b.protocol || ""));
        break;
      case "local":
        cmp = String(a.localAddress || "").localeCompare(String(b.localAddress || ""));
        if (cmp === 0) cmp = (a.localPort || 0) - (b.localPort || 0);
        break;
      case "remote":
        cmp = String(a.remoteAddress || "").localeCompare(String(b.remoteAddress || ""));
        if (cmp === 0) cmp = (a.remotePort || 0) - (b.remotePort || 0);
        break;
      case "hostname":
        cmp = String(a.remoteHostname || a.remoteAddress || "").localeCompare(
          String(b.remoteHostname || b.remoteAddress || ""),
          undefined,
          { sensitivity: "base" },
        );
        break;
      case "state":
        cmp = String(a.state || "").localeCompare(String(b.state || ""));
        break;
      default:
        cmp = 0;
    }
    if (cmp === 0) {
      cmp = String(a.id || "").localeCompare(String(b.id || ""));
    }
    return cmp * dir;
  });
}
