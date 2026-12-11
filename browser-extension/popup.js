import {
  DEFAULT_SETTINGS,
  normalizeSettings,
} from "./media.js";

const byId = (id) => document.getElementById(id);
const statusNode = byId("connection");
const feedback = byId("feedback");

function renderConnectionState(connected) {
  if (connected) {
    statusNode.textContent = "Connected to FluxNet";
    statusNode.className = "connection connected";
    feedback.textContent = "Connected to FluxNet. Automatic detection is active; approve each download handoff.";
  } else {
    statusNode.textContent = "Not running";
    statusNode.className = "connection disconnected";
    feedback.textContent = "FluxNet is not running — start the app. The extension will reconnect automatically.";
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

function populateSettings(settings) {
  byId("automatic-video").checked = settings.automaticVideoDetection;
  byId("automatic-download").checked = settings.automaticDownloadDetection;
  byId("video-overlay").checked = settings.videoOverlay;
  byId("file-types").value = settings.fileTypes.join(", ");
  byId("excluded-domains").value = settings.excludedDomains.join(", ");
}

async function loadSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  populateSettings(normalizeSettings(settings ?? DEFAULT_SETTINGS));
}

byId("scan").addEventListener("click", async () => {
  feedback.textContent = "Scanning active tab for videos…";
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
      throw new Error("Open an HTTP or HTTPS page before scanning.");
    }
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "fluxnet:collect" });
    } catch {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["video-sources.js", "download-gesture.js", "content.js"],
      });
    }
    feedback.textContent = "Tab scanned. Click the download icon on any video to download with FluxNet.";
  } catch (error) {
    feedback.textContent = error.message || "Could not scan this tab.";
  }
});

byId("save-settings").addEventListener("click", async () => {
  const settings = normalizeSettings({
    automaticVideoDetection: byId("automatic-video").checked,
    automaticDownloadDetection: byId("automatic-download").checked,
    videoOverlay: byId("video-overlay").checked,
    fileTypes: byId("file-types").value.split(/[,\s]+/),
    excludedDomains: byId("excluded-domains").value.split(/[,\s]+/),
  });
  try {
    await chrome.storage.local.set({ settings });
    populateSettings(settings);
    feedback.textContent = "Detection settings saved.";
  } catch (error) {
    feedback.textContent = `Could not save detection settings: ${error.message}`;
  }
});

if (chrome.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes.fluxnetConnected) {
      renderConnectionState(changes.fluxnetConnected.newValue === true);
    }
  });
}

void Promise.all([refreshConnectionStatus(), loadSettings()]).catch((error) => {
  feedback.textContent = `Could not load extension settings: ${error.message}`;
});
