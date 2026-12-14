use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const MAX_DNS_CACHE_ENTRIES: usize = 512;
const DNS_CACHE_TTL: Duration = Duration::from_secs(600);
const MAX_TABLE_BUFFER_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveConnectionRow {
    pub id: String,
    pub pid: u32,
    pub process_name: String,
    pub process_path: Option<String>,
    pub protocol: String,
    pub local_address: String,
    pub local_port: u16,
    pub local_endpoint: String,
    pub remote_address: String,
    pub remote_port: u16,
    pub remote_endpoint: String,
    pub remote_hostname: Option<String>,
    pub state: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveConnectionsSnapshot {
    pub connections: Vec<LiveConnectionRow>,
    pub total_connections: usize,
    pub distinct_processes: usize,
    pub distinct_remote_hosts: usize,
    pub captured_at_ms: u64,
}

#[derive(Clone)]
struct DnsCacheEntry {
    hostname: Option<String>,
    updated_at: Instant,
}

struct BoundedDnsCache {
    entries: HashMap<IpAddr, DnsCacheEntry>,
    max_entries: usize,
    ttl: Duration,
}

impl BoundedDnsCache {
    fn new(max_entries: usize, ttl: Duration) -> Self {
        Self {
            entries: HashMap::new(),
            max_entries: max_entries.max(1),
            ttl,
        }
    }

    fn get(&mut self, ip: &IpAddr, now: Instant) -> Option<DnsCacheEntry> {
        let entry = self.entries.get(ip)?;
        if now.saturating_duration_since(entry.updated_at) > self.ttl {
            self.entries.remove(ip);
            return None;
        }
        Some(entry.clone())
    }

    fn insert(&mut self, ip: IpAddr, entry: DnsCacheEntry) {
        if !self.entries.contains_key(&ip) && self.entries.len() >= self.max_entries {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, v)| v.updated_at)
                .map(|(k, _)| *k)
            {
                self.entries.remove(&oldest_key);
            }
        }
        self.entries.insert(ip, entry);
    }
}

fn dns_cache() -> &'static Mutex<BoundedDnsCache> {
    static CACHE: OnceLock<Mutex<BoundedDnsCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BoundedDnsCache::new(MAX_DNS_CACHE_ENTRIES, DNS_CACHE_TTL)))
}

#[cfg(windows)]
fn dns_worker_sender() -> &'static std::sync::mpsc::SyncSender<IpAddr> {
    static SENDER: OnceLock<std::sync::mpsc::SyncSender<IpAddr>> = OnceLock::new();
    SENDER.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::sync_channel::<IpAddr>(128);
        let _ = std::thread::Builder::new()
            .name("fluxnet-rdns".into())
            .spawn(move || {
                // Initialize Winsock once for getnameinfo on this worker thread.
                unsafe {
                    use windows_sys::Win32::Networking::WinSock::{WSADATA, WSAStartup};
                    let mut wsa: WSADATA = std::mem::zeroed();
                    let _ = WSAStartup(0x0202, &mut wsa);
                }
                while let Ok(ip) = rx.recv() {
                    let resolved_name = reverse_dns_lookup_windows(ip);
                    if let Ok(mut cache) = dns_cache().lock() {
                        cache.insert(
                            ip,
                            DnsCacheEntry {
                                hostname: resolved_name,
                                updated_at: Instant::now(),
                            },
                        );
                    }
                }
            });
        tx
    })
}

fn should_reverse_dns(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            !v4.is_unspecified() && !v4.is_loopback() && !v4.is_multicast() && !v4.is_broadcast()
        }
        IpAddr::V6(v6) => !v6.is_unspecified() && !v6.is_loopback() && !v6.is_multicast(),
    }
}

fn lookup_cached_or_queue_hostname(ip: IpAddr) -> Option<String> {
    if !should_reverse_dns(ip) {
        return None;
    }
    let now = Instant::now();
    if let Ok(mut cache) = dns_cache().lock() {
        if let Some(entry) = cache.get(&ip, now) {
            return entry.hostname;
        }
        cache.insert(
            ip,
            DnsCacheEntry {
                hostname: None,
                updated_at: now,
            },
        );
    }
    #[cfg(windows)]
    {
        let _ = dns_worker_sender().try_send(ip);
    }
    None
}

#[cfg(windows)]
fn reverse_dns_lookup_windows(ip: IpAddr) -> Option<String> {
    use windows_sys::Win32::Networking::WinSock::{
        AF_INET, AF_INET6, NI_MAXHOST, NI_NAMEREQD, SOCKADDR, SOCKADDR_IN, SOCKADDR_IN6,
        getnameinfo,
    };

    let mut host_buf = [0u8; NI_MAXHOST as usize];
    let rc = match ip {
        IpAddr::V4(v4) => {
            let mut sa: SOCKADDR_IN = unsafe { std::mem::zeroed() };
            sa.sin_family = AF_INET;
            sa.sin_addr.S_un.S_addr = u32::from_ne_bytes(v4.octets());
            unsafe {
                getnameinfo(
                    (&sa as *const SOCKADDR_IN).cast::<SOCKADDR>(),
                    std::mem::size_of::<SOCKADDR_IN>() as i32,
                    host_buf.as_mut_ptr(),
                    host_buf.len() as u32,
                    std::ptr::null_mut(),
                    0,
                    NI_NAMEREQD as i32,
                )
            }
        }
        IpAddr::V6(v6) => {
            let mut sa: SOCKADDR_IN6 = unsafe { std::mem::zeroed() };
            sa.sin6_family = AF_INET6;
            sa.sin6_addr.u.Byte = v6.octets();
            unsafe {
                getnameinfo(
                    (&sa as *const SOCKADDR_IN6).cast::<SOCKADDR>(),
                    std::mem::size_of::<SOCKADDR_IN6>() as i32,
                    host_buf.as_mut_ptr(),
                    host_buf.len() as u32,
                    std::ptr::null_mut(),
                    0,
                    NI_NAMEREQD as i32,
                )
            }
        }
    };
    if rc != 0 {
        return None;
    }
    let nul_pos = host_buf.iter().position(|&b| b == 0).unwrap_or(host_buf.len());
    let name = std::str::from_utf8(&host_buf[..nul_pos]).ok()?.trim();
    if name.is_empty() || name.eq_ignore_ascii_case(&ip.to_string()) {
        return None;
    }
    Some(name.to_owned())
}

pub fn format_tcp_state(state: u32) -> &'static str {
    match state {
        1 => "CLOSED",
        2 => "LISTENING",
        3 => "SYN_SENT",
        4 => "SYN_RCVD",
        5 => "ESTABLISHED",
        6 => "FIN_WAIT1",
        7 => "FIN_WAIT2",
        8 => "CLOSE_WAIT",
        9 => "CLOSING",
        10 => "LAST_ACK",
        11 => "TIME_WAIT",
        12 => "DELETE_TCB",
        _ => "UNKNOWN",
    }
}

pub fn format_endpoint(ip: IpAddr, port: u16) -> String {
    match ip {
        IpAddr::V4(v4) => format!("{v4}:{port}"),
        IpAddr::V6(v6) => format!("[{v6}]:{port}"),
    }
}

pub fn network_port_to_host(raw_port: u32) -> u16 {
    u16::from_be((raw_port & 0xFFFF) as u16)
}

#[cfg(windows)]
fn resolve_process_info(
    pid: u32,
    cache: &mut HashMap<u32, (String, Option<String>)>,
) -> (String, Option<String>) {
    if let Some(found) = cache.get(&pid) {
        return found.clone();
    }
    let resolved = if pid == 0 {
        ("System Idle Process".to_owned(), None)
    } else if pid == 4 {
        ("System".to_owned(), None)
    } else {
        query_process_image_name(pid).unwrap_or_else(|| (format!("PID {pid}"), None))
    };
    cache.insert(pid, resolved.clone());
    resolved
}

#[cfg(windows)]
fn query_process_image_name(pid: u32) -> Option<(String, Option<String>)> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };

    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
    unsafe { CloseHandle(handle) };
    if ok == 0 || len == 0 {
        return None;
    }
    let full_path = String::from_utf16_lossy(&buf[..len as usize]);
    let name = std::path::Path::new(&full_path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("PID {pid}"));
    Some((name, Some(full_path)))
}

#[cfg(windows)]
fn read_extended_tcp_table(family: u32) -> Vec<u8> {
    use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, TCP_TABLE_OWNER_PID_ALL,
    };

    let mut size: u32 = 0;
    let _ = unsafe {
        GetExtendedTcpTable(
            std::ptr::null_mut(),
            &mut size,
            0,
            family,
            TCP_TABLE_OWNER_PID_ALL,
            0,
        )
    };
    if size == 0 || (size as usize) > MAX_TABLE_BUFFER_BYTES {
        return Vec::new();
    }
    for _ in 0..3 {
        let mut buf = vec![0u8; size as usize];
        let rc = unsafe {
            GetExtendedTcpTable(
                buf.as_mut_ptr().cast(),
                &mut size,
                0,
                family,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            )
        };
        if rc == NO_ERROR {
            return buf;
        }
        if rc != ERROR_INSUFFICIENT_BUFFER || (size as usize) > MAX_TABLE_BUFFER_BYTES {
            break;
        }
    }
    Vec::new()
}

#[cfg(windows)]
fn read_extended_udp_table(family: u32) -> Vec<u8> {
    use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedUdpTable, UDP_TABLE_OWNER_PID,
    };

    let mut size: u32 = 0;
    let _ = unsafe {
        GetExtendedUdpTable(
            std::ptr::null_mut(),
            &mut size,
            0,
            family,
            UDP_TABLE_OWNER_PID,
            0,
        )
    };
    if size == 0 || (size as usize) > MAX_TABLE_BUFFER_BYTES {
        return Vec::new();
    }
    for _ in 0..3 {
        let mut buf = vec![0u8; size as usize];
        let rc = unsafe {
            GetExtendedUdpTable(
                buf.as_mut_ptr().cast(),
                &mut size,
                0,
                family,
                UDP_TABLE_OWNER_PID,
                0,
            )
        };
        if rc == NO_ERROR {
            return buf;
        }
        if rc != ERROR_INSUFFICIENT_BUFFER || (size as usize) > MAX_TABLE_BUFFER_BYTES {
            break;
        }
    }
    Vec::new()
}

#[cfg(windows)]
pub fn collect_live_connections() -> LiveConnectionsSnapshot {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
        MIB_TCPTABLE_OWNER_PID, MIB_UDP6ROW_OWNER_PID, MIB_UDP6TABLE_OWNER_PID,
        MIB_UDPROW_OWNER_PID, MIB_UDPTABLE_OWNER_PID,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    let mut rows = Vec::new();
    let mut pid_cache: HashMap<u32, (String, Option<String>)> = HashMap::new();

    // 1. TCP IPv4
    let tcp4 = read_extended_tcp_table(AF_INET as u32);
    if tcp4.len() >= std::mem::size_of::<u32>() {
        let table = unsafe { &*(tcp4.as_ptr().cast::<MIB_TCPTABLE_OWNER_PID>()) };
        let count = table.dwNumEntries as usize;
        let max_rows = (tcp4.len().saturating_sub(std::mem::size_of::<u32>()))
            / std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
        let entries = unsafe {
            std::slice::from_raw_parts(table.table.as_ptr(), count.min(max_rows))
        };
        for row in entries {
            let local_ip = IpAddr::V4(Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes()));
            let local_port = network_port_to_host(row.dwLocalPort);
            let remote_ip = IpAddr::V4(Ipv4Addr::from(row.dwRemoteAddr.to_ne_bytes()));
            let remote_port = if row.dwState == 2 {
                0
            } else {
                network_port_to_host(row.dwRemotePort)
            };
            let (process_name, process_path) = resolve_process_info(row.dwOwningPid, &mut pid_cache);
            let local_endpoint = format_endpoint(local_ip, local_port);
            let remote_endpoint = format_endpoint(remote_ip, remote_port);
            let state = format_tcp_state(row.dwState).to_owned();
            let remote_hostname = if row.dwState == 2 {
                None
            } else {
                lookup_cached_or_queue_hostname(remote_ip)
            };
            rows.push(LiveConnectionRow {
                id: format!("TCP|{}|{local_endpoint}|{remote_endpoint}", row.dwOwningPid),
                pid: row.dwOwningPid,
                process_name,
                process_path,
                protocol: "TCP".into(),
                local_address: local_ip.to_string(),
                local_port,
                local_endpoint,
                remote_address: remote_ip.to_string(),
                remote_port,
                remote_endpoint,
                remote_hostname,
                state,
            });
        }
    }

    // 2. TCP IPv6
    let tcp6 = read_extended_tcp_table(AF_INET6 as u32);
    if tcp6.len() >= std::mem::size_of::<u32>() {
        let table = unsafe { &*(tcp6.as_ptr().cast::<MIB_TCP6TABLE_OWNER_PID>()) };
        let count = table.dwNumEntries as usize;
        let max_rows = (tcp6.len().saturating_sub(std::mem::size_of::<u32>()))
            / std::mem::size_of::<MIB_TCP6ROW_OWNER_PID>();
        let entries = unsafe {
            std::slice::from_raw_parts(table.table.as_ptr(), count.min(max_rows))
        };
        for row in entries {
            let local_ip = IpAddr::V6(Ipv6Addr::from(row.ucLocalAddr));
            let local_port = network_port_to_host(row.dwLocalPort);
            let remote_ip = IpAddr::V6(Ipv6Addr::from(row.ucRemoteAddr));
            let remote_port = if row.dwState == 2 {
                0
            } else {
                network_port_to_host(row.dwRemotePort)
            };
            let (process_name, process_path) = resolve_process_info(row.dwOwningPid, &mut pid_cache);
            let local_endpoint = format_endpoint(local_ip, local_port);
            let remote_endpoint = format_endpoint(remote_ip, remote_port);
            let state = format_tcp_state(row.dwState).to_owned();
            let remote_hostname = if row.dwState == 2 {
                None
            } else {
                lookup_cached_or_queue_hostname(remote_ip)
            };
            rows.push(LiveConnectionRow {
                id: format!("TCP6|{}|{local_endpoint}|{remote_endpoint}", row.dwOwningPid),
                pid: row.dwOwningPid,
                process_name,
                process_path,
                protocol: "TCP".into(),
                local_address: local_ip.to_string(),
                local_port,
                local_endpoint,
                remote_address: remote_ip.to_string(),
                remote_port,
                remote_endpoint,
                remote_hostname,
                state,
            });
        }
    }

    // 3. UDP IPv4
    let udp4 = read_extended_udp_table(AF_INET as u32);
    if udp4.len() >= std::mem::size_of::<u32>() {
        let table = unsafe { &*(udp4.as_ptr().cast::<MIB_UDPTABLE_OWNER_PID>()) };
        let count = table.dwNumEntries as usize;
        let max_rows = (udp4.len().saturating_sub(std::mem::size_of::<u32>()))
            / std::mem::size_of::<MIB_UDPROW_OWNER_PID>();
        let entries = unsafe {
            std::slice::from_raw_parts(table.table.as_ptr(), count.min(max_rows))
        };
        for row in entries {
            let local_ip = IpAddr::V4(Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes()));
            let local_port = network_port_to_host(row.dwLocalPort);
            let (process_name, process_path) = resolve_process_info(row.dwOwningPid, &mut pid_cache);
            let local_endpoint = format_endpoint(local_ip, local_port);
            rows.push(LiveConnectionRow {
                id: format!("UDP|{}|{local_endpoint}|*:*", row.dwOwningPid),
                pid: row.dwOwningPid,
                process_name,
                process_path,
                protocol: "UDP".into(),
                local_address: local_ip.to_string(),
                local_port,
                local_endpoint,
                remote_address: "*".into(),
                remote_port: 0,
                remote_endpoint: "*:*".into(),
                remote_hostname: None,
                state: "LISTENING".into(),
            });
        }
    }

    // 4. UDP IPv6
    let udp6 = read_extended_udp_table(AF_INET6 as u32);
    if udp6.len() >= std::mem::size_of::<u32>() {
        let table = unsafe { &*(udp6.as_ptr().cast::<MIB_UDP6TABLE_OWNER_PID>()) };
        let count = table.dwNumEntries as usize;
        let max_rows = (udp6.len().saturating_sub(std::mem::size_of::<u32>()))
            / std::mem::size_of::<MIB_UDP6ROW_OWNER_PID>();
        let entries = unsafe {
            std::slice::from_raw_parts(table.table.as_ptr(), count.min(max_rows))
        };
        for row in entries {
            let local_ip = IpAddr::V6(Ipv6Addr::from(row.ucLocalAddr));
            let local_port = network_port_to_host(row.dwLocalPort);
            let (process_name, process_path) = resolve_process_info(row.dwOwningPid, &mut pid_cache);
            let local_endpoint = format_endpoint(local_ip, local_port);
            rows.push(LiveConnectionRow {
                id: format!("UDP6|{}|{local_endpoint}|*:*", row.dwOwningPid),
                pid: row.dwOwningPid,
                process_name,
                process_path,
                protocol: "UDP".into(),
                local_address: local_ip.to_string(),
                local_port,
                local_endpoint,
                remote_address: "*".into(),
                remote_port: 0,
                remote_endpoint: "*:*".into(),
                remote_hostname: None,
                state: "LISTENING".into(),
            });
        }
    }

    build_snapshot(rows)
}

#[cfg(not(windows))]
pub fn collect_live_connections() -> LiveConnectionsSnapshot {
    build_snapshot(Vec::new())
}

pub fn build_snapshot(connections: Vec<LiveConnectionRow>) -> LiveConnectionsSnapshot {
    let total_connections = connections.len();
    let distinct_processes = connections
        .iter()
        .map(|row| row.pid)
        .collect::<HashSet<_>>()
        .len();
    let distinct_remote_hosts = connections
        .iter()
        .filter(|row| {
            !row.remote_address.is_empty()
                && row.remote_address != "*"
                && row.remote_address != "0.0.0.0"
                && row.remote_address != "::"
        })
        .map(|row| row.remote_address.as_str())
        .collect::<HashSet<_>>()
        .len();
    let captured_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64;

    LiveConnectionsSnapshot {
        connections,
        total_connections,
        distinct_processes,
        distinct_remote_hosts,
        captured_at_ms,
    }
}

#[tauri::command]
pub async fn get_live_connections() -> Result<LiveConnectionsSnapshot, String> {
    tauri::async_runtime::spawn_blocking(collect_live_connections)
        .await
        .map_err(|_| "Could not read Windows network connections.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_tcp_states_ports_and_ipv4_ipv6_endpoints() {
        assert_eq!(format_tcp_state(2), "LISTENING");
        assert_eq!(format_tcp_state(5), "ESTABLISHED");
        assert_eq!(format_tcp_state(11), "TIME_WAIT");
        assert_eq!(format_tcp_state(99), "UNKNOWN");

        // Port 443 in network byte order (0x01BB -> 0xBB01 as little-endian u16)
        let raw_443 = u32::from(443u16.to_be());
        assert_eq!(network_port_to_host(raw_443), 443);

        assert_eq!(
            format_endpoint(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)), 443),
            "1.1.1.1:443"
        );
        assert_eq!(
            format_endpoint(IpAddr::V6(Ipv6Addr::LOCALHOST), 8080),
            "[::1]:8080"
        );
    }

    #[test]
    fn bounded_dns_cache_evicts_oldest_and_respects_ttl() {
        let mut cache = BoundedDnsCache::new(2, Duration::from_secs(60));
        let t0 = Instant::now();
        let ip1 = IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1));
        let ip2 = IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8));
        let ip3 = IpAddr::V4(Ipv4Addr::new(9, 9, 9, 9));

        cache.insert(
            ip1,
            DnsCacheEntry {
                hostname: Some("one.one.one.one".into()),
                updated_at: t0,
            },
        );
        cache.insert(
            ip2,
            DnsCacheEntry {
                hostname: Some("dns.google".into()),
                updated_at: t0 + Duration::from_secs(1),
            },
        );
        // Inserting 3rd entry evicts oldest (ip1)
        cache.insert(
            ip3,
            DnsCacheEntry {
                hostname: Some("dns.quad9.net".into()),
                updated_at: t0 + Duration::from_secs(2),
            },
        );
        assert_eq!(cache.entries.len(), 2);
        assert!(cache.get(&ip1, t0 + Duration::from_secs(3)).is_none());
        assert_eq!(
            cache
                .get(&ip2, t0 + Duration::from_secs(3))
                .and_then(|e| e.hostname),
            Some("dns.google".into())
        );
        // Expired TTL returns None
        assert!(cache.get(&ip2, t0 + Duration::from_secs(120)).is_none());
    }

    #[test]
    fn build_snapshot_counts_distinct_processes_and_remote_hosts() {
        let snap = build_snapshot(vec![
            LiveConnectionRow {
                id: "1".into(),
                pid: 100,
                process_name: "chrome.exe".into(),
                process_path: None,
                protocol: "TCP".into(),
                local_address: "192.168.1.5".into(),
                local_port: 50000,
                local_endpoint: "192.168.1.5:50000".into(),
                remote_address: "1.1.1.1".into(),
                remote_port: 443,
                remote_endpoint: "1.1.1.1:443".into(),
                remote_hostname: Some("one.one.one.one".into()),
                state: "ESTABLISHED".into(),
            },
            LiveConnectionRow {
                id: "2".into(),
                pid: 100,
                process_name: "chrome.exe".into(),
                process_path: None,
                protocol: "TCP".into(),
                local_address: "192.168.1.5".into(),
                local_port: 50001,
                local_endpoint: "192.168.1.5:50001".into(),
                remote_address: "1.1.1.1".into(),
                remote_port: 443,
                remote_endpoint: "1.1.1.1:443".into(),
                remote_hostname: Some("one.one.one.one".into()),
                state: "ESTABLISHED".into(),
            },
            LiveConnectionRow {
                id: "3".into(),
                pid: 200,
                process_name: "fluxnet.exe".into(),
                process_path: None,
                protocol: "UDP".into(),
                local_address: "0.0.0.0".into(),
                local_port: 5353,
                local_endpoint: "0.0.0.0:5353".into(),
                remote_address: "*".into(),
                remote_port: 0,
                remote_endpoint: "*:*".into(),
                remote_hostname: None,
                state: "LISTENING".into(),
            },
        ]);
        assert_eq!(snap.total_connections, 3);
        assert_eq!(snap.distinct_processes, 2);
        assert_eq!(snap.distinct_remote_hosts, 1);
    }

    #[cfg(windows)]
    #[test]
    fn windows_live_connections_enumerates_without_admin() {
        let snap = collect_live_connections();
        assert!(
            snap.total_connections > 0,
            "Windows should expose at least one active/listening TCP or UDP socket without admin"
        );
        assert!(snap.distinct_processes > 0);
    }
}
