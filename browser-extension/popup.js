const byId = (id) => document.getElementById(id);
const statusNode = byId("connection");

function renderConnectionState(connected) {
  if (connected) {
    statusNode.textContent = "Connected to FluxNet";
    statusNode.className = "connection connected";
  } else {
    statusNode.textContent = "Not running";
    statusNode.className = "connection disconnected";
  }
}

async function refreshConnectionStatus() {
  try {
    const cached = await chrome.storage.local.get("fluxnetConnected");
    if (typeof cached?.fluxnetConnected === "boolean") {
      renderConnectionState(cached.fluxnetConnected);
    }
    const response = await chrome.runtime.sendMessage({
      type: "fluxnet:connection-status",
      refresh: true,
    });
    renderConnectionState(response?.connected === true);
  } catch {
    renderConnectionState(false);
  }
}

if (chrome.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes.fluxnetConnected) {
      renderConnectionState(changes.fluxnetConnected.newValue === true);
    }
  });
}

void refreshConnectionStatus();
