import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import {
  createDownloadResource,
  createVideoDownloadFilename,
  createNativeMessage,
  classifyMediaUrl,
  deduplicateResources,
  DEFAULT_SETTINGS,
  appendProcessedDownloadId,
  downloadPromptDecision,
  downloadResourceIdentity,
  hasPendingDownloadPrompt,
  isEligibleDownload,
  isExcludedDomain,
  isInstagramAudioOnlyUrl,
  isInstagramVideoOnlyUrl,
  isPartialMediaResponse,
  normalizeInstagramMediaUrl,
  normalizeSettings,
  parseDashManifest,
  parseHlsManifest,
  reconnectDelayMinutes,
  takeUserDownloadIntent,
  validateDownloadMessage,
  validateMediaMessage,
  validateUnsupportedMessage,
} from "../media.js";
import {
  createTabMessageBroker,
  isMessageableTabUrl,
  shouldCollectOnTabUpdate,
} from "../tab-messaging.js";
import "../video-sources.js";
import "../download-gesture.js";

const { videoSourceLabel, canDownloadVideoSource } = globalThis.FluxNetVideoSources;
const { createDownloadGestureTracker } = globalThis.FluxNetDownloadGesture;
const { selectVideoOverlayPlayer } = globalThis.FluxNetVideoMedia;

function createContentScriptHarness(initialVideos = [], options = {}) {
  let sendMessageHandler = typeof options.onSendMessage === "function" ? options.onSendMessage : null;
  const animationFrames = [];
  const mutationObservers = [];
  const hosts = [];
  const sentMessages = [];
  const videos = [...initialVideos];
  const runtimeListeners = [];

  class MockElement {
    constructor() {
      this.dataset = {};
      this.style = {};
      this.listeners = new Map();
      this.children = [];
      this.value = "";
      this.hidden = false;
      this.disabled = false;
    }

    addEventListener(type, listener) {
      const listeners = this.listeners.get(type) || [];
      listeners.push(listener);
      this.listeners.set(type, listeners);
    }

    append(child) {
      this.children.push(child);
      if (!this.value) this.value = child.value;
    }

    replaceChildren(...nodes) {
      this.children = [];
      this.value = "";
      for (const node of nodes) {
        this.append(node);
      }
    }

    querySelector() {
      return null;
    }

    querySelectorAll() {
      return [];
    }

    attachShadow() {
      const elements = new Map();
      const shadow = {
        set innerHTML(_html) {},
        querySelector(selector) {
          if (!elements.has(selector)) elements.set(selector, new MockElement());
          return elements.get(selector);
        },
        querySelectorAll() {
          return [];
        },
      };
      this._shadow = shadow;
      return shadow;
    }

    closest(selector) {
      return selector === "video" && this instanceof MockVideo ? this : null;
    }

    matches(selector) {
      return selector === "video" && this instanceof MockVideo;
    }

    getBoundingClientRect() {
      return { width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 };
    }
  }

  class MockVideo extends MockElement {
    constructor({ paused = false } = {}) {
      super();
      this.currentSrc = "blob:https://www.instagram.com/reel-id";
      this.src = this.currentSrc;
      this.videoWidth = 720;
      this.videoHeight = 900;
      this.paused = paused;
      this.ended = false;
      this.isConnected = true;
    }

    getAttribute() {
      return null;
    }

    getClientRects() {
      return [this.getBoundingClientRect()];
    }

    getBoundingClientRect() {
      return { width: 360, height: 450, top: 100, right: 360, bottom: 550, left: 0 };
    }
  }

  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback;
      mutationObservers.push(this);
    }

    observe() {}
  }

  const clickListeners = [];
  const docListeners = new Map();
  const document = {
    title: "Instagram video",
    documentElement: { append: (host) => hosts.push(host) },
    addEventListener(type, listener) {
      if (type === "click") clickListeners.push(listener);
      const list = docListeners.get(type) || [];
      list.push(listener);
      docListeners.set(type, list);
    },
    dispatchEvent(event) {
      for (const listener of docListeners.get(event.type) || []) {
        listener(event);
      }
      return true;
    },
    createElement: () => new MockElement(),
    querySelectorAll: (selector) => selector === "video" ? videos : [],
  };
  const context = {
    Element: MockElement,
    HTMLVideoElement: MockVideo,
    MutationObserver: MockMutationObserver,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
    },
    PerformanceObserver: undefined,
    document,
    window: { addEventListener() {} },
    location: options.location || { hostname: "www.instagram.com" },
    URL,
    atob,
    TextDecoder,
    queueMicrotask,
    innerHeight: 1_000,
    innerWidth: 1_200,
    performance: {
      getEntriesByName: () => [],
      getEntriesByType: () => [],
      now: () => 0,
    },
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    requestAnimationFrame: (callback) => animationFrames.push(callback),
    chrome: {
      runtime: {
        onMessage: { addListener: (listener) => runtimeListeners.push(listener) },
        sendMessage: (message) => {
          sentMessages.push(message);
          if (sendMessageHandler) {
            return Promise.resolve().then(() => sendMessageHandler(message));
          }
          return Promise.resolve({ ok: true });
        },
      },
      storage: { local: { get: () => Promise.resolve({ settings: {} }) } },
    },
  };
  const vmContext = createContext(context);
  const contentScripts = [
    "../video-sources.js",
    "../download-gesture.js",
    "../content.js",
  ];

  return readFile(new URL(contentScripts[0], import.meta.url), "utf8")
    .then(async (videoSources) => {
      const scripts = await Promise.all(contentScripts.slice(1)
        .map((file) => readFile(new URL(file, import.meta.url), "utf8")));
      new Script([videoSources, ...scripts].join("\n"), { filename: "content-scripts.js" })
        .runInContext(vmContext);
      return Promise.resolve().then(() => ({
        videos,
        hosts,
        sentMessages,
        clickListeners,
        document,
        mutationObservers,
        runtimeListeners,
        animationFrames,
        MockVideo,
        setSendMessageHandler(handler) {
          sendMessageHandler = handler;
        },
      }));
    });
}

test("manifest key produces the allowlisted stable extension ID", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  const publicKey = Buffer.from(manifest.key, "base64");
  const hash = createHash("sha256").update(publicKey).digest();
  const id = [...hash.subarray(0, 16)]
    .map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15)))
    .join("");
  assert.equal(id, "clgiddogjgpjllmjgpffopnmighkmhae");
  assert.equal(manifest.permissions.includes("alarms"), true);
});

test("content scripts have no duplicate declarations in their shared scope", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  const sources = await Promise.all(manifest.content_scripts.flatMap(({ js }) => js)
    .map((file) => readFile(new URL(`../${file}`, import.meta.url), "utf8")));
  assert.doesNotThrow(() => new Script(sources.join("\n"), { filename: "content-scripts.js" }));
});

test("automatic Native Messaging handoffs do not require a pairing code", () => {
  const resource = { url: "https://cdn.example/video.mp4" };
  assert.deepEqual(createNativeMessage("sendMedia", resource), {
    action: "sendMedia",
    resource,
  });
  assert.throws(() => createNativeMessage("unknown", resource));
});

test("Native Messaging reconnection retries are capped with increasing delays", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map(reconnectDelayMinutes),
    [1, 2, 4, 5, 5, 5],
  );
  assert.equal(reconnectDelayMinutes(7), null);
});

test("classifies supported direct media and unsupported manifests", () => {
  assert.equal(classifyMediaUrl("https://cdn.example/a.mp4?token=1").mediaType, "mp4");
  assert.equal(classifyMediaUrl("https://cdn.example/a.webm").downloadable, true);
  assert.equal(classifyMediaUrl("https://cdn.example/a.m3u8").downloadable, false);
  assert.equal(classifyMediaUrl("https://cdn.example/a.mpd").mediaType, "dash");
  assert.equal(classifyMediaUrl("https://cdn.example/a.mkv"), null);
  assert.equal(classifyMediaUrl("https://cdn.example/video?id=1", "video/mp4").mediaType, "mp4");
  assert.equal(classifyMediaUrl("https://cdn.example/audio.mp3", "audio/mpeg"), null);
  assert.equal(classifyMediaUrl("https://cdn.example/unknown", "video/x-msvideo"), null);
  assert.equal(classifyMediaUrl("https://cdn.example/a.jpg"), null);
  assert.equal(classifyMediaUrl("https://cdn.example/a.mp4", "image/jpeg"), null);
  assert.equal(classifyMediaUrl("https://cdn.example/a.mp4", "application/pdf"), null);
  assert.equal(classifyMediaUrl("https://cdn.example/a.mp4", "audio/mpeg"), null);
});

test("normalizes Instagram CDN byte-range MP4 video URLs while preserving signed query parameters", () => {
  const videoEfg = Buffer.from(JSON.stringify({
    vencode_tag: "ig-xpvds.clips.c2-C3.dash_vp9-basic-gen2-hfr_1080p",
    xpv_asset_id: 1817297752803357,
  })).toString("base64").replace(/=+$/, "") + "%3D%3D";
  const signedVideoUrl = `https://instagram.fdac5-2.fna.fbcdn.net/o1/v/t2/f2/m367/clip.mp4?_nc_cat=110&efg=${videoEfg}&ccb=17-1&oh=00_AQR_signed&oe=6AF5453F&bytestart=5248832&byteend=8727821`;
  const expectedNormalized = `https://instagram.fdac5-2.fna.fbcdn.net/o1/v/t2/f2/m367/clip.mp4?_nc_cat=110&efg=${videoEfg}&ccb=17-1&oh=00_AQR_signed&oe=6AF5453F`;

  assert.equal(normalizeInstagramMediaUrl(signedVideoUrl), expectedNormalized);
  assert.deepEqual(classifyMediaUrl(signedVideoUrl), {
    url: expectedNormalized,
    mediaType: "mp4",
    downloadable: true,
  });
  assert.deepEqual(
    classifyMediaUrl("https://scontent.cdninstagram.com/v/t51/clip.mp4?bytestart=0&byteend=823&oh=sig&oe=123"),
    {
      url: "https://scontent.cdninstagram.com/v/t51/clip.mp4?oh=sig&oe=123",
      mediaType: "mp4",
      downloadable: true,
    },
  );
  assert.equal(
    classifyMediaUrl("https://scontent.cdninstagram.com/v/t51/clip.mp4?bytestart=500&byteend=100&oh=sig"),
    null,
  );
  assert.equal(
    classifyMediaUrl("https://scontent.cdninstagram.com/v/t51/clip.mp4?bytestart=invalid&byteend=100"),
    null,
  );
  assert.equal(
    classifyMediaUrl("https://scontent.cdninstagram.com/v/t51/clip.mp4?signature=abc").downloadable,
    true,
  );
  assert.equal(
    classifyMediaUrl("https://cdn.example/video.mp4?bytestart=0&byteend=823").downloadable,
    true,
  );
});

test("distinguishes Instagram DASH video and audio-only tracks and prevents audio/video collision", () => {
  const videoEfg = Buffer.from(JSON.stringify({
    vencode_tag: "ig-xpvds.clips.c1-C3.dash_r2evevp9-r1gen2vp9_q90",
    xpv_asset_id: 2428283994246079,
  })).toString("base64");
  const audioEfg = Buffer.from(JSON.stringify({
    vencode_tag: "ig-xpvds.clips.c1-C3.dash_ln_heaac_vbr3_audio",
    xpv_asset_id: 2428283994246079,
  })).toString("base64");

  const videoUrl = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/video_track.mp4?_nc_cat=1&efg=${encodeURIComponent(videoEfg)}&oh=sig_v&oe=6AF53D88&bytestart=1927935&byteend=2606410`;
  const audioUrl = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m78/audio_track.mp4?_nc_cat=1&efg=${encodeURIComponent(audioEfg)}&oh=sig_a&oe=6AF1457A&bytestart=179584&byteend=198777`;
  const pathOnlyAudioUrl = "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m78/audio_only.mp4?oh=sig_a2&oe=6AF1457A&bytestart=0&byteend=1024";

  assert.equal(isInstagramAudioOnlyUrl(videoUrl), false);
  assert.equal(isInstagramAudioOnlyUrl(audioUrl), true);
  assert.equal(isInstagramAudioOnlyUrl(pathOnlyAudioUrl), true);
  assert.equal(classifyMediaUrl(audioUrl), null);
  assert.equal(classifyMediaUrl(pathOnlyAudioUrl), null);

  const deduplicated = deduplicateResources([
    { url: audioUrl, mediaType: "mp4", pageTitle: "Audio Track" },
    { url: videoUrl, mediaType: "mp4", pageTitle: "Instagram Reel" },
    { url: pathOnlyAudioUrl, mediaType: "mp4", pageTitle: "Fallback Audio Track" },
  ]);
  assert.equal(deduplicated.length, 1);
  assert.equal(
    deduplicated[0].url,
    `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/video_track.mp4?_nc_cat=1&efg=${encodeURIComponent(videoEfg)}&oh=sig_v&oe=6AF53D88`,
  );
  assert.equal(deduplicated[0].downloadable, true);
});

test("does not validate un-normalized byte-range or audio-only URLs for the MP4 download handoff", () => {
  const audioEfg = Buffer.from(JSON.stringify({
    vencode_tag: "ig-xpvds.clips.c2-C3.dash_ln_heaac_vbr3_audio",
  })).toString("base64");
  for (const url of [
    "https://scontent.cdninstagram.com/v/t51/reel.mp4?bytestart=0&byteend=10399&token=private",
    "https://instagram.fdac5-1.fna.fbcdn.net/v/t51/story.mp4?signature=private&bytestart=0&byteend=10399",
    `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m78/audio.mp4?efg=${encodeURIComponent(audioEfg)}&oh=sig`,
  ]) {
    assert.equal(validateMediaMessage({
      url,
      mediaType: "mp4",
      downloadable: true,
      pageTitle: "Instagram",
      pageDomain: "www.instagram.com",
    }), false);
  }
  assert.equal(validateMediaMessage({
    url: "https://scontent.cdninstagram.com/v/t51/reel.mp4?token=private",
    mediaType: "mp4",
    downloadable: true,
    pageTitle: "Instagram",
    pageDomain: "www.instagram.com",
  }), true);
});

test("identifies unrecoverable Instagram partial video responses while allowing valid range-capable sources", () => {
  assert.equal(isPartialMediaResponse(
    "https://scontent.cdninstagram.com/v/t51/reel.mp4?bytestart=0&byteend=10399&token=private",
    200,
    [{ name: "Content-Type", value: "video/mp4" }],
  ), false);
  assert.equal(isPartialMediaResponse(
    "https://scontent.cdninstagram.com/v/t51/reel.mp4?bytestart=500&byteend=100&token=private",
    200,
    [{ name: "Content-Type", value: "video/mp4" }],
  ), true);
  assert.equal(isPartialMediaResponse(
    "https://instagram.fdac5-1.fna.fbcdn.net/v/t51/story.mp4?signature=private",
    206,
    [{ name: "Content-Type", value: "video/mp4" }],
  ), true);
  assert.equal(isPartialMediaResponse(
    "https://scontent.cdninstagram.com/v/t51/reel.mp4?signature=private",
    200,
    [{ name: "cOnTeNt-RaNgE", value: "bytes 0-10399/847392" }],
  ), true);
  assert.equal(isPartialMediaResponse(
    "https://scontent.cdninstagram.com/v/t51/reel.mp4?signature=private",
    206,
    [
      { name: "Content-Type", value: "video/mp4" },
      { name: "Content-Range", value: "bytes 0-10399/847392" },
      { name: "Content-Length", value: "10400" },
    ],
  ), false);
  assert.equal(isPartialMediaResponse(
    "https://scontent.cdninstagram.com/v/t51/reel.mp4?signature=private",
    206,
    [
      { name: "Content-Type", value: "video/mp4" },
      { name: "Content-Range", value: "bytes 0-10399/847392" },
      { name: "Content-Length", value: "9999" },
    ],
  ), true);
  assert.equal(isPartialMediaResponse(
    "https://scontent.cdninstagram.com/v/t51/complete.mp4?signature=private",
    200,
    [{ name: "Content-Type", value: "video/mp4" }, { name: "Content-Length", value: "847392" }],
  ), false);
  assert.equal(isPartialMediaResponse(
    "https://scontent.cdninstagram.com/v/t51/complete.mp4?signature=private",
    206,
    [
      { name: "Content-Type", value: "video/mp4" },
      { name: "Content-Range", value: "bytes 0-847391/847392" },
      { name: "Content-Length", value: "847392" },
    ],
  ), false);
  assert.equal(isPartialMediaResponse(
    "https://cdn.example/video.mp4",
    206,
    [{ name: "Content-Range", value: "bytes 0-10399/847392" }],
  ), false);
  assert.equal(isPartialMediaResponse("https://cdn.example/video.mp4", 200, []), false);
});

test("classifies extensionless and generic-MIME video only with decoded player evidence", () => {
  const playable = (url, mimeType = "") => classifyMediaUrl(url, mimeType, true);

  assert.deepEqual(classifyMediaUrl("https://cdn.example/media?id=1", "video/mp4; codecs=avc1"), {
    url: "https://cdn.example/media?id=1",
    mediaType: "mp4",
    downloadable: true,
  });
  assert.deepEqual(playable("https://cdn.example/media?id=1", "application/octet-stream"), {
    url: "https://cdn.example/media?id=1",
    mediaType: "unsupported-video",
    downloadable: false,
  });
  assert.equal(classifyMediaUrl("https://cdn.example/media?id=1", "application/octet-stream"), null);
  assert.equal(playable("https://cdn.example/media.mkv", "video/x-matroska").mediaType, "unsupported-video");
  assert.equal(playable("https://cdn.example/media.avi", "application/octet-stream").mediaType, "unsupported-video");
  assert.equal(playable("https://cdn.example/media.ogg", "video/ogg").mediaType, "unsupported-video");
  assert.equal(playable("https://cdn.example/audio.mp3", "video/mp4"), null);
  assert.equal(playable("https://cdn.example/image.jpg", "video/mp4"), null);
  assert.equal(playable("https://cdn.example/image.jpg", "application/octet-stream"), null);
  assert.equal(playable("https://cdn.example/document.pdf"), null);
  assert.equal(playable("https://cdn.example/archive.zip"), null);
  assert.equal(playable("https://cdn.example/installer.exe"), null);
  assert.equal(playable("https://cdn.example/audio.mp3", "audio/mpeg"), null);
  assert.equal(playable("blob:https://cdn.example/stream-id", "application/octet-stream"), null);
});

test("validates unsupported video reports only with playable dimensions", () => {
  const resource = {
    url: "https://cdn.example/media?id=1",
    mediaType: "unsupported-video",
    pageTitle: "Video",
    pageDomain: "example.com",
    mimeType: "application/octet-stream",
    width: 1280,
    height: 720,
  };
  assert.equal(validateUnsupportedMessage(resource), true);
  assert.equal(validateUnsupportedMessage({ ...resource, width: null }), false);
  assert.equal(validateUnsupportedMessage({ ...resource, url: "https://cdn.example/document.pdf" }), false);
  assert.equal(validateUnsupportedMessage({ ...resource, url: "blob:https://cdn.example/stream-id" }), false);
});

test("unknown source resolution is never presented as a quality variant", () => {
  const source = { url: "https://cdn.example/source.mp4", mediaType: "mp4", width: null, height: null };
  assert.equal(videoSourceLabel(source, 0, 1), "Original source · MP4 · resolution unavailable");
  assert.equal(videoSourceLabel({ ...source, width: 1280 }, 0, 1), "Original source · MP4 · resolution unavailable");
  assert.equal(videoSourceLabel({ ...source, width: 1920, height: 1080 }, 0, 1), "1080p (1920 × 1080)");
});

test("multiple URLs with unknown dimensions are separate sources, not quality variants", () => {
  const first = { url: "https://cdn.example/a.mp4", mediaType: "mp4", width: null, height: null };
  const second = { url: "https://cdn.example/b.mp4", mediaType: "mp4", width: null, height: null };
  const labels = [
    videoSourceLabel(first, 0, 2),
    videoSourceLabel(second, 1, 2),
  ];
  assert.deepEqual(labels, [
    "Source 1 · MP4 · resolution unavailable",
    "Source 2 · MP4 · resolution unavailable",
  ]);
  assert.equal(labels.some((label) => /\b(?:1080|720|480)p\b/.test(label)), false);
});

test("video download stays disabled until resource registration finishes", () => {
  const pending = { registered: false, pending: true };
  assert.equal(canDownloadVideoSource(pending), false);
  assert.equal(canDownloadVideoSource({ registered: false, pending: false }), false);
  assert.equal(canDownloadVideoSource({ registered: true, pending: false }), true);
  assert.equal(canDownloadVideoSource({ registered: true }, true), false);
});

test("parses accessible HLS variant playlists and audio tracks", () => {
  const parsed = parseHlsManifest(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2800000,AVERAGE-BANDWIDTH=2500000,RESOLUTION=1920x1080,AUDIO="audio"
video/1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720
video/720/index.m3u8
`, "https://cdn.example/master.m3u8");
  assert.deepEqual(parsed.variants.map(({ url, width, height }) => ({ url, width, height })), [
    { url: "https://cdn.example/video/1080/index.m3u8", width: 1920, height: 1080 },
    { url: "https://cdn.example/video/720/index.m3u8", width: 1280, height: 720 },
  ]);
  assert.deepEqual(parsed.audioTracks, [{
    name: "English",
    url: "https://cdn.example/audio/en.m3u8",
    groupId: "audio",
    default: true,
  }]);
  const audioOnly = parseHlsManifest(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"
audio.m3u8
`, "https://cdn.example/audio-master.m3u8");
  assert.equal(audioOnly.variants.length, 0);
  assert.throws(() => parseHlsManifest("#EXT-X-TARGETDURATION:6", "https://cdn.example/a.m3u8"));
});

test("parses finite HLS fMP4 media playlists with declared initialization data", () => {
  const parsed = parseHlsManifest(`#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6,
segment-1.m4s
#EXTINF:4,
segment-2.m4s
#EXT-X-ENDLIST
`, "https://cdn.example/media/index.m3u8");
  assert.deepEqual(parsed.playlist, {
    version: 1,
    container: "fmp4",
    manifestSizeBytes: new TextEncoder().encode(`#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6,
segment-1.m4s
#EXTINF:4,
segment-2.m4s
#EXT-X-ENDLIST
`).byteLength,
    init: { url: "https://cdn.example/media/init.mp4" },
    segments: [
      { url: "https://cdn.example/media/segment-1.m4s" },
      { url: "https://cdn.example/media/segment-2.m4s" },
    ],
    expectedBytes: null,
  });
  const resource = {
    url: "https://cdn.example/media/index.m3u8",
    mediaType: "hls",
    downloadable: true,
    hlsPlaylist: parsed.playlist,
    pageTitle: "Example video",
    pageDomain: "example.com",
    mimeType: null,
    totalBytes: null,
  };
  assert.equal(validateMediaMessage(resource), true);
  assert.equal(validateDownloadMessage(resource), true);
  assert.equal(createVideoDownloadFilename({
    mediaType: "hls",
    pageTitle: "Instagram",
    pageDomain: "www.instagram.com",
  }), "Instagram_Video.mp4");
});

test("resolves explicit and implicit HLS byte ranges in declared order", () => {
  const parsed = parseHlsManifest(`#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MAP:URI="media.mp4",BYTERANGE="4@0"
#EXTINF:1,
#EXT-X-BYTERANGE:4@4
media.mp4
#EXTINF:1,
#EXT-X-BYTERANGE:4
media.mp4
#EXT-X-ENDLIST
`, "https://cdn.example/playlist.m3u8");
  assert.deepEqual(parsed.playlist.init.byteRange, { length: 4, offset: 0 });
  assert.deepEqual(parsed.playlist.segments.map((segment) => segment.byteRange), [
    { length: 4, offset: 4 },
    { length: 4, offset: 8 },
  ]);
  assert.equal(parsed.playlist.expectedBytes, 12);
});

test("rejects incomplete, encrypted, malformed, and uninitialized HLS media playlists", () => {
  const base = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4,
segment.m4s`;
  assert.throws(() => parseHlsManifest(`#EXTM3U
#EXTINF:4,
segment.m4s
#EXT-X-ENDLIST
`, "https://cdn.example/playlist.m3u8"), /initialization/i);
  assert.throws(() => parseHlsManifest(`${base}
`, "https://cdn.example/playlist.m3u8"), /ENDLIST/i);
  assert.throws(() => parseHlsManifest(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="key"
#EXTINF:4,
segment.m4s
#EXT-X-ENDLIST
`, "https://cdn.example/playlist.m3u8"), /encrypted|key-signaled/i);
  assert.throws(() => parseHlsManifest(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4,BYTERANGE="4"
#EXTINF:4,
segment.m4s
#EXT-X-ENDLIST
`, "https://cdn.example/playlist.m3u8"), /attribute|quoted/i);
  assert.throws(() => parseHlsManifest(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4,
segment.m4s
`, "https://cdn.example/playlist.m3u8"), /ENDLIST/i);
  assert.throws(() => parseHlsManifest(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4"
#EXT-X-ENDLIST
`, "https://cdn.example/playlist.m3u8"), /no media segments/i);
});

test("rejects HLS playlists with excessive segment counts and malformed byte ranges", () => {
  const segments = Array.from({ length: 65 }, (_, index) =>
    `#EXTINF:1,\nsegment-${index}.m4s`).join("\n");
  assert.throws(() => parseHlsManifest(`#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MAP:URI="init.mp4"
${segments}
#EXT-X-ENDLIST
`, "https://cdn.example/playlist.m3u8"), /64-segment limit/i);
  assert.throws(() => parseHlsManifest(`#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MAP:URI="init.mp4",BYTERANGE="0@0"
#EXTINF:1,
segment.mp4
#EXT-X-ENDLIST
`, "https://cdn.example/playlist.m3u8"), /byte range/i);
});

test("rejects oversized manifests and unsafe HLS resource URLs", () => {
assert.throws(() => parseHlsManifest(
  `#EXTM3U\n${"#".repeat(1_048_576)}`,
  "https://cdn.example/playlist.m3u8",
), /1 MiB/i);
assert.throws(() => parseHlsManifest(`#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MAP:URI="init.mp4"
#EXTINF:1,
javascript:alert(1)
#EXT-X-ENDLIST
`, "https://cdn.example/playlist.m3u8"), /segment URL is invalid/i);
assert.throws(() => parseHlsManifest(`#EXTM3U
#EXT-X-TARGETDURATION:1
#EXT-X-MAP:URI="https://user:password@cdn.example/init.mp4"
#EXTINF:1,
segment.m4s
#EXT-X-ENDLIST
`, "https://cdn.example/playlist.m3u8"), /initialization URL is missing or invalid/i);
});

test("parses DASH video representations and associated audio adaptations", () => {
  const parsed = parseDashManifest(`<MPD>
  <Period>
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <Representation id="v1080" bandwidth="4000000" width="1920" height="1080"><BaseURL>video/1080.mp4</BaseURL></Representation>
      <Representation id="v720" bandwidth="1800000" width="1280" height="720"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" contentType="audio" lang="en"/>
  </Period>
</MPD>`, "https://cdn.example/manifest.mpd");
  assert.deepEqual(parsed.variants, [
    { id: "v1080", url: "https://cdn.example/video/1080.mp4", width: 1920, height: 1080, bandwidth: 4000000 },
    { id: "v720", url: null, width: 1280, height: 720, bandwidth: 1800000 },
  ]);
  assert.deepEqual(parsed.audioTracks, [{
    name: "en",
    url: null,
    groupId: null,
    default: false,
  }]);
  assert.throws(() => parseDashManifest("<NotMPD/>", "https://cdn.example/a.mpd"));
});

test("filters non-HTTP and credential-bearing URLs", () => {
  assert.equal(classifyMediaUrl("file:///C:/video.mp4"), null);
  assert.equal(classifyMediaUrl("https://user:pass@cdn.example/video.mp4"), null);
});

test("deduplicates resources by exact URL", () => {
  const items = [
    { url: "https://cdn.example/a.mp4", pageTitle: "first" },
    { url: "https://cdn.example/a.mp4", pageTitle: "duplicate" },
  ];
  assert.equal(deduplicateResources(items).length, 1);
});

test("deduplicates Instagram video renditions with rotating CDN signatures", () => {
  const resources = [
    { url: "https://scontent.cdninstagram.com/v/t51/clip.mp4?_nc_sid=new", mediaType: "mp4", pageTitle: "Latest" },
    { url: "https://scontent.cdninstagram.com/v/t51/clip.mp4?_nc_sid=old", mediaType: "mp4", pageTitle: "Old" },
    { url: "https://scontent.cdninstagram.com/v/t51/other.mp4?_nc_sid=new", mediaType: "mp4", pageTitle: "Other clip" },
    { url: "https://cdn.example/clip.mp4?token=old", mediaType: "mp4" },
    { url: "https://cdn.example/clip.mp4?token=new", mediaType: "mp4" },
  ];
  const deduplicated = deduplicateResources(resources);
  assert.equal(deduplicated.length, 4);
  assert.equal(deduplicated[0].pageTitle, "Latest");
  assert.equal(deduplicated[1].pageTitle, "Other clip");
});

test("associates Instagram blob playback with its confirmed MP4 without ambiguous overlays", () => {
  const instagramVideo = {};
  const otherVideo = {};
  const players = [
    {
      video: instagramVideo,
      urls: ["blob:https://www.instagram.com/4fd0"],
      visible: true,
      width: 720,
      height: 900,
      playing: true,
    },
    {
      video: otherVideo,
      urls: ["blob:https://www.instagram.com/9a12"],
      visible: true,
      width: 720,
      height: 900,
      playing: false,
    },
  ];
  const mp4Url = "https://scontent.cdninstagram.com/v/t51/clip.mp4?signature=exact";
  assert.equal(selectVideoOverlayPlayer(players, mp4Url), instagramVideo);
  assert.equal(selectVideoOverlayPlayer([
    ...players,
    { ...players[1], video: {}, playing: true },
  ], mp4Url), null);
  assert.equal(selectVideoOverlayPlayer([
    { ...players[0], visible: false },
  ], mp4Url), null);

  const exactSourceVideo = {};
  assert.equal(selectVideoOverlayPlayer([
    { ...players[1], video: exactSourceVideo, urls: [mp4Url] },
    players[0],
  ], mp4Url), exactSourceVideo);
});

test("the first video click retries a confirmed Instagram blob-to-MP4 association", async () => {
  const harness = await createContentScriptHarness();
  const video = new harness.MockVideo({ paused: true });
  harness.videos.push(video);
  const mp4Url = "https://scontent.cdninstagram.com/reel.mp4?signature=first-click";
  harness.document.dispatchEvent({
    type: "fluxnet:mse-video-source",
    detail: { blobUrl: video.currentSrc, mediaUrl: mp4Url },
  });
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: mp4Url,
    mediaType: "mp4",
    mimeType: "video/mp4",
  });
  assert.equal(harness.hosts.length, 1);

  harness.clickListeners[0]({
    button: 0,
    target: video,
    isTrusted: true,
    defaultPrevented: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    composedPath: () => [video],
  });
  video.paused = false;
  while (harness.animationFrames.length) harness.animationFrames.shift()();

  assert.equal(harness.hosts.length, 1);
  assert.equal(harness.sentMessages.some((message) => message.type === "fluxnet:video-download"), false);
});

test("a confirmed MP4 is associated when an Instagram blob video is discovered later", async () => {
  const harness = await createContentScriptHarness();
  const mp4Url = "https://scontent.cdninstagram.com/reel.mp4?signature=delayed";
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: mp4Url,
    mediaType: "mp4",
    mimeType: "video/mp4",
  });

  const video = new harness.MockVideo();
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);
  harness.document.dispatchEvent({
    type: "fluxnet:mse-video-source",
    detail: { blobUrl: video.currentSrc, mediaUrl: mp4Url },
  });
  video.listeners.get("playing")[0]();

  assert.equal(harness.hosts.length, 1);
  assert.equal(harness.sentMessages.some((message) => message.type === "fluxnet:video-download"), false);
});

test("normalizes file filters and excludes matching subdomains", () => {
  const settings = normalizeSettings({
    fileTypes: [".PDF", "exe", "bad/type", "pdf"],
    excludedDomains: ["example.com", ".internal.test."],
  });
  assert.deepEqual(settings.fileTypes, ["pdf", "exe"]);
  assert.equal(isExcludedDomain("cdn.example.com", settings.excludedDomains), true);
  assert.equal(isExcludedDomain("notexample.com", settings.excludedDomains), false);
  assert.equal(isEligibleDownload({
    url: "https://assets.allowed.test/file.pdf",
    filename: "file.pdf",
  }, settings), true);
  assert.equal(isEligibleDownload({
    url: "https://assets.allowed.test/file.zip",
    filename: "file.zip",
  }, settings), false);
  assert.equal(isEligibleDownload({
    url: "https://internal.test/file.pdf",
    filename: "file.pdf",
  }, settings), false);
  assert.equal(isEligibleDownload({
    url: "https://assets.allowed.test/file.pdf",
    referrer: "https://internal.test/article",
    filename: "file.pdf",
  }, settings), false);
  assert.equal(isEligibleDownload({
    url: "https://user:pass@example.com/file.pdf",
    filename: "file.pdf",
  }, settings), false);
});

test("builds sanitized browser download metadata without referrer or headers", () => {
  const resource = createDownloadResource({
    url: "https://files.example/document.pdf?token=signed",
    filename: "C:\\Downloads\\document.pdf",
    mime: "application/pdf",
    totalBytes: 12345,
    bytesReceived: 45,
    tabId: 7,
    referrer: "https://private.example/path",
    requestHeaders: [{ name: "Authorization", value: "secret" }],
  });

  assert.deepEqual(resource, {
    url: "https://files.example/document.pdf?token=signed",
    mediaType: "pdf",
    pageTitle: "document.pdf",
    pageDomain: "private.example",
    tabId: 7,
    filename: "document.pdf",
    mimeType: "application/pdf",
    totalBytes: 12345,
    observedBytes: 45,
    width: null,
    height: null,
  });
});

test("video handoff filenames prefer titles and never derive names from CDN URLs", () => {
  const cdnFilename = "a".repeat(180) + ".mp4";
  const genericIg = createVideoDownloadFilename({
    mediaType: "mp4",
    pageTitle: "Instagram",
    pageDomain: "www.instagram.com",
    url: `https://scontent.cdninstagram.com/${cdnFilename}?token=private#clip`,
  });
  assert.match(genericIg, /^Instagram_Video_[0-9a-f]{8}\.mp4$/);
  assert.equal(genericIg.includes("aaaa"), false);
  assert.equal(genericIg.includes("private"), false);
  assert.equal(createVideoDownloadFilename({
    mediaType: "webm",
    pageTitle: "夏の旅: Final/Clip?",
    pageDomain: "www.instagram.com",
    url: `https://scontent.cdninstagram.com/${cdnFilename}?token=private#clip`,
  }), "夏の旅_ Final_Clip_.webm");
  const longTitle = createVideoDownloadFilename({
    mediaType: "mp4",
    pageTitle: "é".repeat(100),
    pageDomain: "www.facebook.com",
    url: `https://video.xx.fbcdn.net/${cdnFilename}?tracking=1`,
  });
  assert.equal([...longTitle.slice(0, -4)].length, 80);
  assert.equal(longTitle.endsWith(".mp4"), true);
  assert.equal(createVideoDownloadFilename({
    mediaType: "mp4",
    pageTitle: "https://cdn.example/hash.mp4?token=private",
    pageDomain: "facebook.com",
  }), "Facebook_Video.mp4");
});

test("deduplicates browser download events without storing signed query strings", () => {
  const first = downloadResourceIdentity({
    url: "https://files.example/archive.zip?token=first",
    filename: "archive.zip",
  });
  const repeated = downloadResourceIdentity({
    url: "https://files.example/archive.zip?token=second",
    filename: "archive.zip",
  });
  assert.equal(first, repeated);
  assert.equal(first.includes("token="), false);
  assert.notEqual(first, downloadResourceIdentity({
    url: "https://files.example/other.zip",
    filename: "other.zip",
  }));
});

test("requires a trusted click and permits one nearby scripted anchor click", () => {
  const tracker = createDownloadGestureTracker(1_000);
  assert.equal(tracker.authorizeDownloadClick(false, 10), null);
  assert.equal(tracker.authorizeDownloadClick(true, 20), "trusted");

  tracker.noteTrustedClick(100);
  assert.equal(tracker.authorizeDownloadClick(false, 1_099), "correlated");
  assert.equal(tracker.authorizeDownloadClick(false, 1_100), null);

  tracker.noteTrustedClick(2_000);
  assert.equal(tracker.authorizeDownloadClick(false, 3_001), null);
  assert.equal(tracker.authorizeDownloadClick(true, 4_000), "trusted");
});

test("claims Chrome download IDs once while allowing distinct and intentional repeat downloads", () => {
  const processedIds = [];
  const first = appendProcessedDownloadId(processedIds, 12);
  assert.deepEqual(first, [12]);
  assert.equal(appendProcessedDownloadId(first, 12), null);

  const separateDownload = appendProcessedDownloadId(first, 13);
  assert.deepEqual(separateDownload, [12, 13]);

  const repeatedResource = {
    url: "https://files.example/report.pdf?token=first",
    filename: "report.pdf",
  };
  assert.equal(hasPendingDownloadPrompt({
    "download-12": { kind: "download", resource: repeatedResource },
  }, repeatedResource), true);
  assert.equal(hasPendingDownloadPrompt({}, repeatedResource), false);

  const repeatedUrlAfterAResolvedPrompt = appendProcessedDownloadId(separateDownload, 14);
  assert.deepEqual(repeatedUrlAfterAResolvedPrompt, [12, 13, 14]);
  assert.equal(appendProcessedDownloadId(repeatedUrlAfterAResolvedPrompt, -1), null);
});

test("only suppresses ordinary download prompts while an identical prompt is pending", () => {
  const resource = {
    url: "https://files.example/report.pdf?token=first",
    filename: "report.pdf",
  };
  const pendingPrompts = {
    "download-1": {
      kind: "download",
      resource,
    },
  };

  assert.equal(hasPendingDownloadPrompt(pendingPrompts, {
    url: "https://files.example/report.pdf?token=retry",
    filename: "report.pdf",
  }), true);
  assert.equal(hasPendingDownloadPrompt({}, resource), false);
});

test("matches ordinary download prompts only to recent same-tab user link clicks", () => {
  const intent = {
    url: "https://files.example/report.pdf?token=one",
    tabId: 7,
    at: 90_000,
    gestureKind: "trusted",
  };
  const stale = { url: "https://files.example/old.zip", tabId: 7, at: 1 };
  const match = takeUserDownloadIntent({
    url: intent.url,
    finalUrl: "https://files.example/report.pdf?token=one",
    tabId: 7,
  }, [stale, intent], 100_000);
  assert.deepEqual(match, { intent, remaining: [] });
  assert.deepEqual(takeUserDownloadIntent({
    url: intent.url,
    tabId: 8,
  }, [intent], 100_000), { intent: null, remaining: [intent] });
  assert.equal(takeUserDownloadIntent({
    url: intent.url,
    tabId: 8,
  }, [{ ...intent, allowDifferentTab: true }], 100_000).intent.allowDifferentTab, true);
  assert.deepEqual(takeUserDownloadIntent({
    url: intent.url,
    tabId: 7,
  }, [intent], 120_001), { intent: null, remaining: [] });
  assert.deepEqual(takeUserDownloadIntent({
    url: intent.url,
    tabId: 7,
  }, [{ url: intent.url, tabId: 7, at: 99_000 }], 100_000), { intent: null, remaining: [] });
});

test("applies remembered browser prompt choices by file type", () => {
  const declined = downloadPromptDecision("browser", "pdf", true, DEFAULT_SETTINGS);
  assert.equal(declined.fileTypes.includes("pdf"), false);
  const accepted = downloadPromptDecision("fluxnet", "bin", true, DEFAULT_SETTINGS);
  assert.equal(accepted.fileTypes.includes("bin"), true);
  assert.equal(downloadPromptDecision("browser", "pdf", false, DEFAULT_SETTINGS), null);
  assert.throws(() => downloadPromptDecision("ignore", "pdf", true, DEFAULT_SETTINGS));
});

test("validates only bounded direct media handoff messages", () => {
  const base = {
    url: "https://cdn.example/a.mp4?key=x",
    mediaType: "mp4",
    pageTitle: "Page",
    pageDomain: "example.com",
  };
  assert.equal(validateMediaMessage(base), true);
  assert.equal(validateMediaMessage({ ...base, mediaType: "hls" }), false);
  assert.equal(validateMediaMessage({ ...base, pageTitle: "x".repeat(513) }), false);
  assert.equal(validateMediaMessage({ ...base, url: `https://cdn.example/${"x".repeat(8200)}.mp4` }), false);
  assert.equal(validateMediaMessage({
    ...base,
    url: "https://cdn.example/video.webm",
    mediaType: "webm",
  }), true);
  assert.equal(validateMediaMessage({
    ...base,
    url: "https://cdn.example/video.mkv",
    mediaType: "mkv",
  }), false);
});

test("validates browser download handoffs and native messaging envelopes", () => {
  const resource = {
    url: "https://files.example/kit.zip?sig=temporary",
    mediaType: "zip",
    pageTitle: "kit.zip",
    pageDomain: "files.example",
    filename: "kit.zip",
    mimeType: "application/zip",
    totalBytes: 4096,
  };
  assert.equal(validateDownloadMessage(resource), true);
  assert.equal(validateDownloadMessage({ ...resource, url: "https://user:pass@files.example/kit.zip" }), false);
  assert.deepEqual(createNativeMessage("sendDownload", "a".repeat(32), resource), {
    action: "sendDownload",
    pairingCode: "a".repeat(32),
    resource,
  });
  assert.throws(() => createNativeMessage("sendDownload", "short", resource));
  assert.throws(() => createNativeMessage("unknown", "a".repeat(32), resource));
});

test("validates manifests only as explicitly unsupported reports", () => {
  const message = {
    url: "https://cdn.example/playlist.m3u8",
    mediaType: "hls",
    pageTitle: "Page",
    pageDomain: "example.com",
  };
  assert.equal(validateUnsupportedMessage(message), true);
  assert.equal(validateUnsupportedMessage({ ...message, mediaType: "mp4" }), false);
  assert.equal(validateUnsupportedMessage({ ...message, url: "https://cdn.example/video.mp4" }), false);
});

function createFakeTimerHarness() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimer(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    pendingCount() {
      return timers.size;
    },
    async flushAll() {
      const batch = [...timers.entries()];
      timers.clear();
      for (const [, entry] of batch) {
        entry.callback();
      }
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

test("skips restricted pages and defers collect while a tab is still navigating", async () => {
  assert.equal(isMessageableTabUrl("https://www.instagram.com/reel/ABC123/"), true);
  assert.equal(isMessageableTabUrl("http://localhost:8080/video.html"), true);
  assert.equal(isMessageableTabUrl("chrome://extensions/"), false);
  assert.equal(isMessageableTabUrl("chrome-extension://clgiddogjgpjllmjgpffopnmighkmhae/popup.html"), false);
  assert.equal(isMessageableTabUrl("https://chromewebstore.google.com/detail/example"), false);
  assert.equal(isMessageableTabUrl("about:blank"), false);

  assert.equal(shouldCollectOnTabUpdate({ url: "https://www.instagram.com/reel/1/", status: "loading" }, {
    url: "https://www.instagram.com/reel/1/",
    status: "loading",
  }), false);
  assert.equal(shouldCollectOnTabUpdate({ status: "complete" }, {
    url: "https://www.instagram.com/reel/1/",
    status: "complete",
  }), true);

  const sent = [];
  const tabsApi = {
    async get(tabId) {
      return tabId === 7
        ? { id: 7, url: "chrome://extensions/", status: "complete" }
        : { id: tabId, url: "https://www.instagram.com/reel/1/", status: "loading" };
    },
    async sendMessage(tabId, message, options) {
      sent.push({ tabId, message, options });
      return { ok: true };
    },
  };
  const broker = createTabMessageBroker({ tabsApi });

  const restrictedResult = await broker.handleTabUpdated(7, { status: "complete" }, {
    id: 7,
    url: "chrome://extensions/",
    status: "complete",
  });
  assert.equal(restrictedResult.delivered, false);
  assert.equal(sent.length, 0);

  const loadingResult = await broker.handleTabUpdated(12, { url: "https://www.instagram.com/reel/1/", status: "loading" }, {
    id: 12,
    url: "https://www.instagram.com/reel/1/",
    status: "loading",
  });
  assert.equal(loadingResult.delivered, false);
  assert.equal(loadingResult.reason, "deferred-until-ready");
  assert.equal(sent.length, 0);
});

test("recovers missed resource-confirmed messages after page reload when content script becomes ready", async () => {
  const timers = createFakeTimerHarness();
  let receiverReady = false;
  const delivered = [];
  const reelUrl = "https://www.instagram.com/reel/RELOAD1/";
  const mediaUrl = "https://scontent.cdninstagram.com/v/t50.2886-16/reel.mp4?efg=video";
  const tabsApi = {
    async get(tabId) {
      return { id: tabId, url: reelUrl, status: "complete" };
    },
    async sendMessage(tabId, message, options) {
      if (!receiverReady) {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
      delivered.push({ tabId, message, options });
      return { ok: true };
    },
  };
  const broker = createTabMessageBroker({
    tabsApi,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // Page reload begins; webRequest detects MP4 before document_idle injects content.js.
  await broker.handleTabUpdated(21, { status: "loading" }, { id: 21, url: reelUrl, status: "loading" });
  const initial = await broker.sendToTab(21, {
    type: "fluxnet:resource-confirmed",
    url: mediaUrl,
    mediaType: "mp4",
    downloadable: true,
  }, {
    tabUrl: reelUrl,
    expectedUrl: reelUrl,
    queueOnUnavailable: true,
    retryOnMissingReceiver: true,
  });
  assert.equal(initial.delivered, false);
  assert.equal(initial.reason, "receiving-end-missing");
  assert.equal(initial.queued, true);
  assert.equal(broker.pendingCount(21), 1);

  // Content script finishes loading and announces readiness.
  receiverReady = true;
  const ready = await broker.handleContentReady(21, reelUrl);
  assert.equal(ready.replayed, 1);
  assert.equal(broker.pendingCount(21), 0);
  assert.equal(timers.pendingCount(), 0);
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].options, { frameId: 0 });
  assert.equal(delivered[0].message.type, "fluxnet:resource-confirmed");
  assert.equal(delivered[0].message.url, mediaUrl);
});

test("handles Instagram SPA navigation by collecting on url change and dropping stale Reel confirmations", async () => {
  const timers = createFakeTimerHarness();
  let receiverReady = false;
  let currentUrl = "https://www.instagram.com/reel/FIRST/";
  const delivered = [];
  const tabsApi = {
    async get(tabId) {
      return { id: tabId, url: currentUrl, status: "complete" };
    },
    async sendMessage(tabId, message, options) {
      if (!receiverReady) {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
      delivered.push({ tabId, message, options });
      return { ok: true };
    },
  };
  const broker = createTabMessageBroker({
    tabsApi,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  // Queue a confirmation for the first Reel while content script was unavailable.
  await broker.sendToTab(30, {
    type: "fluxnet:resource-confirmed",
    url: "https://scontent.cdninstagram.com/v/first.mp4",
    mediaType: "mp4",
    downloadable: true,
  }, {
    tabUrl: currentUrl,
    expectedUrl: currentUrl,
    queueOnUnavailable: true,
  });
  assert.equal(broker.pendingCount(30), 1);

  // User navigates via Instagram SPA pushState to a second Reel (status stays "complete").
  receiverReady = true;
  currentUrl = "https://www.instagram.com/reel/SECOND/";
  const spaResult = await broker.handleTabUpdated(30, { url: currentUrl }, {
    id: 30,
    url: currentUrl,
    status: "complete",
  });
  assert.equal(spaResult.delivered, true);
  assert.equal(broker.pendingCount(30), 0);
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0], {
    tabId: 30,
    message: { type: "fluxnet:collect" },
    options: { frameId: 0 },
  });
});

test("cleans up stale tab IDs on removal or replacement and targets top frame only", async () => {
  const timers = createFakeTimerHarness();
  const activeTabs = new Map([
    [41, { id: 41, url: "https://www.instagram.com/reel/OLD/", status: "complete" }],
  ]);
  const calls = [];
  const tabsApi = {
    async get(tabId) {
      const tab = activeTabs.get(tabId);
      if (!tab) throw new Error(`No tab with id: ${tabId}`);
      return tab;
    },
    async sendMessage(tabId, message, options) {
      calls.push({ tabId, message, options });
      if (!activeTabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`);
      throw new Error("Could not establish connection. Receiving end does not exist.");
    },
  };
  const broker = createTabMessageBroker({
    tabsApi,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  await broker.handleTabUpdated(41, { status: "complete" }, activeTabs.get(41));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options, { frameId: 0 });
  assert.equal(timers.pendingCount(), 1);

  // Tab is replaced/closed before retry fires; retry timer must be cancelled and old tab never messaged again.
  activeTabs.delete(41);
  broker.handleTabReplaced(42, 41);
  assert.equal(timers.pendingCount(), 0);
  await timers.flushAll();
  assert.equal(calls.length, 1);

  // Removing a tab with queued messages clears its queue completely.
  activeTabs.set(43, { id: 43, url: "https://www.instagram.com/reel/GONE/", status: "complete" });
  await broker.sendToTab(43, { type: "fluxnet:resource-confirmed", url: "https://cdn.example/a.mp4" }, {
    tabUrl: "https://www.instagram.com/reel/GONE/",
    queueOnUnavailable: true,
  });
  assert.equal(broker.pendingCount(43), 1);
  broker.handleTabRemoved(43);
  assert.equal(broker.pendingCount(43), 0);
});

test("retries collect when content script becomes available shortly after navigation complete", async () => {
  const timers = createFakeTimerHarness();
  let attempts = 0;
  const delivered = [];
  const tabUrl = "https://www.instagram.com/reel/RETRY/";
  const tabsApi = {
    async get(tabId) {
      return { id: tabId, url: tabUrl, status: "complete" };
    },
    async sendMessage(tabId, message, options) {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
      delivered.push({ tabId, message, options });
      return { ok: true };
    },
  };
  const broker = createTabMessageBroker({
    tabsApi,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const first = await broker.handleTabUpdated(55, { status: "complete" }, {
    id: 55,
    url: tabUrl,
    status: "complete",
  });
  assert.equal(first.delivered, false);
  assert.equal(first.reason, "receiving-end-missing");
  assert.equal(timers.pendingCount(), 1);

  await timers.flushAll();
  assert.equal(attempts, 2);
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0], {
    tabId: 55,
    message: { type: "fluxnet:collect" },
    options: { frameId: 0 },
  });
  assert.equal(timers.pendingCount(), 0);
});

test("multi-video Instagram tab preserves exact per-video selection without hijacking already-bound overlays", async () => {
  const harness = await createContentScriptHarness();
  const videoA = new harness.MockVideo({ paused: false });
  videoA.currentSrc = "blob:https://www.instagram.com/reel-video-a";
  videoA.src = videoA.currentSrc;
  videoA.videoWidth = 720;
  videoA.videoHeight = 1280;

  const videoB = new harness.MockVideo({ paused: true });
  videoB.currentSrc = "blob:https://www.instagram.com/reel-video-b";
  videoB.src = videoB.currentSrc;
  videoB.videoWidth = 720;
  videoB.videoHeight = 1280;

  harness.videos.push(videoA, videoB);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [videoA, videoB] }]);

  const urlA = "https://scontent.cdninstagram.com/v/t50.2886-16/video_a.mp4?efg=video_a&oe=111";
  const urlB = "https://scontent.cdninstagram.com/v/t50.2886-16/video_b.mp4?efg=video_b&oe=222";

  // Video A is playing and its MP4 is confirmed via exact MSE mapping -> binds to Video A.
  harness.document.dispatchEvent({
    type: "fluxnet:mse-video-source",
    detail: { blobUrl: videoA.currentSrc, mediaUrl: urlA },
  });
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: urlA,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 1);
  const hostA = harness.hosts[0];

  // Instagram preloads Video B while Video A is STILL playing -> MUST NOT hijack Video A!
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: urlB,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 1);
  assert.equal(hostA._shadow.querySelector(".quality").value, urlA);

  // User scrolls to Video B: Video A pauses, Video B starts playing & MSE maps urlB -> Video B binds to urlB.
  videoA.paused = true;
  videoB.paused = false;
  harness.document.dispatchEvent({
    type: "fluxnet:mse-video-source",
    detail: { blobUrl: videoB.currentSrc, mediaUrl: urlB },
  });
  videoB.listeners.get("playing")[0]();
  assert.equal(harness.hosts.length, 2);
  const hostB = harness.hosts[1];
  assert.equal(hostA._shadow.querySelector(".quality").value, urlA);
  assert.equal(hostB._shadow.querySelector(".quality").value, urlB);

  // User selects Video A AFTER Video B was detected and clicks Download.
  const startA = hostA._shadow.querySelector(".start");
  assert.equal(startA.disabled, false);
  await startA.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  const downloadA = harness.sentMessages.filter((m) => m.type === "fluxnet:video-download").at(-1);
  assert.equal(downloadA.url, urlA);
  assert.equal(downloadA.sourceId, `mp4:${urlA}`);
  assert.equal(downloadA.width, 720);
  assert.equal(downloadA.height, 1280);

  // User selects Video B AFTER Video A and clicks Download.
  const startB = hostB._shadow.querySelector(".start");
  assert.equal(startB.disabled, false);
  await startB.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  const downloadB = harness.sentMessages.filter((m) => m.type === "fluxnet:video-download").at(-1);
  assert.equal(downloadB.url, urlB);
  assert.equal(downloadB.sourceId, `mp4:${urlB}`);
  assert.notEqual(downloadA.videoId, downloadB.videoId);
  assert.notEqual(downloadA.sourceId, downloadB.sourceId);
});

test("refuses ambiguous auto-binding when two competing unattached CDN videos arrive out of order", async () => {
  const harness = await createContentScriptHarness();
  const video = new harness.MockVideo({ paused: true });
  video.currentSrc = "blob:https://www.instagram.com/ambiguous-reel";
  video.src = video.currentSrc;
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  // Two different unattached CDN MP4s arrive while the video is paused (out-of-order preloads).
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: "https://scontent.cdninstagram.com/v/t50/preload_one.mp4?oe=1",
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: "https://scontent.cdninstagram.com/v/t50/preload_two.mp4?oe=2",
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });

  // When playback starts, do NOT guess between the two distinct unattached CDN videos.
  video.paused = false;
  video.listeners.get("playing")[0]();
  assert.equal(harness.hosts.length, 0);
});

test("Instagram recycled video element clears stale overlay binding on blob source change", async () => {
  const harness = await createContentScriptHarness();
  const video = new harness.MockVideo({ paused: false });
  video.currentSrc = "blob:https://www.instagram.com/spa-reel-1";
  video.src = video.currentSrc;
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  const url1 = "https://scontent.cdninstagram.com/v/t50/spa_reel_1.mp4?oe=1";
  harness.document.dispatchEvent({
    type: "fluxnet:mse-video-source",
    detail: { blobUrl: video.currentSrc, mediaUrl: url1 },
  });
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: url1,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 1);
  let removedFirstHost = false;
  harness.hosts[0].remove = () => { removedFirstHost = true; };

  // SPA navigation recycles the same <video> element with a new blob URL and confirms Reel 2.
  video.currentSrc = "blob:https://www.instagram.com/spa-reel-2";
  video.src = video.currentSrc;
  const url2 = "https://scontent.cdninstagram.com/v/t50/spa_reel_2.mp4?oe=2";
  harness.document.dispatchEvent({
    type: "fluxnet:mse-video-source",
    detail: { blobUrl: video.currentSrc, mediaUrl: url2 },
  });
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: url2,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(removedFirstHost, true);
  assert.equal(harness.hosts.length, 2);
  assert.equal(harness.hosts[1]._shadow.querySelector(".quality").value, url2);
});

test("generates distinct, sanitized, extension-preserving filenames for different Instagram videos", () => {
  const reelA = createVideoDownloadFilename({
    mediaType: "mp4",
    pageTitle: "Instagram",
    pageDomain: "www.instagram.com",
    pageUrl: "https://www.instagram.com/alice.dev/reel/C8reelAAA11/",
    url: "https://scontent.cdninstagram.com/v/t50/video_a.mp4?oe=1",
  });
  const reelB = createVideoDownloadFilename({
    mediaType: "mp4",
    pageTitle: "Instagram",
    pageDomain: "www.instagram.com",
    pageUrl: "https://www.instagram.com/bob.dev/reel/C8reelBBB22/",
    url: "https://scontent.cdninstagram.com/v/t50/video_b.mp4?oe=2",
  });
  assert.equal(reelA, "alice.dev_C8reelAAA11.mp4");
  assert.equal(reelB, "bob.dev_C8reelBBB22.mp4");
  assert.notEqual(reelA, reelB);

  const shortcodeOnly = createVideoDownloadFilename({
    mediaType: "mp4",
    pageTitle: "(2) Instagram",
    pageDomain: "www.instagram.com",
    pageUrl: "https://www.instagram.com/reel/C8onlyCode99/",
    url: "https://scontent.cdninstagram.com/v/t50/video_c.mp4?oe=3",
  });
  assert.equal(shortcodeOnly, "Instagram_C8onlyCode99.mp4");

  const feedA = createVideoDownloadFilename({
    mediaType: "mp4",
    pageTitle: "Instagram",
    pageDomain: "www.instagram.com",
    url: "https://scontent.cdninstagram.com/v/t50/feed_clip_1.mp4?oe=1",
  });
  const feedB = createVideoDownloadFilename({
    mediaType: "mp4",
    pageTitle: "Instagram",
    pageDomain: "www.instagram.com",
    url: "https://scontent.cdninstagram.com/v/t50/feed_clip_2.mp4?oe=2",
  });
  assert.notEqual(feedA, feedB);
  assert.match(feedA, /^Instagram_Video_[0-9a-f]{8}\.mp4$/);
  assert.match(feedB, /^Instagram_Video_[0-9a-f]{8}\.mp4$/);

  const traversalSafe = createVideoDownloadFilename({
    mediaType: "mp4",
    pageTitle: "..\\..\\bad:name*?.mp4",
    pageDomain: "www.instagram.com",
    shortcode: "C8safe777",
    url: "https://scontent.cdninstagram.com/v/t50/clip.mp4?oe=4",
  });
  assert.equal(traversalSafe.includes("/"), false);
  assert.equal(traversalSafe.includes("\\"), false);
  assert.equal(traversalSafe.endsWith(".mp4"), true);
});

test("recognizes Instagram /m367/ video and rejects /m78/ and audio-only efg/vencode_tag tracks", () => {
  const m367VideoEfg = Buffer.from(JSON.stringify({
    vencode_tag: "xpv_progressive.instagram.c1.1080p_vp9",
  })).toString("base64");
  const m367Url = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/video.mp4?efg=${encodeURIComponent(m367VideoEfg)}&oh=sig&oe=6AF1457A`;
  assert.equal(isInstagramAudioOnlyUrl(m367Url), false);
  assert.equal(classifyMediaUrl(m367Url, "video/mp4")?.downloadable, true);

  // /m78/ audio track without efg and /m78/ with generic "video" word in vencode_tag
  const m78NoEfg = "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m78/audio.mp4?oh=sig&oe=6AF1457A";
  const m78VideoWordEfg = Buffer.from(JSON.stringify({ vencode_tag: "ig_video_dash_m78" })).toString("base64");
  const m78VideoWord = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m78/audio.mp4?efg=${encodeURIComponent(m78VideoWordEfg)}&oh=sig`;
  assert.equal(isInstagramAudioOnlyUrl(m78NoEfg), true);
  assert.equal(classifyMediaUrl(m78NoEfg, "video/mp4"), null);
  assert.equal(isInstagramAudioOnlyUrl(m78VideoWord), true);
  assert.equal(classifyMediaUrl(m78VideoWord, "video/mp4"), null);

  // Audio-only efg tags that previously bypassed strict delimiter regex (_audio1, audio_only, space-corrupted '+')
  const audio1Efg = Buffer.from(JSON.stringify({ vencode_tag: "ig_dash_audio1_vbr" })).toString("base64");
  const audioOnlyEfg = Buffer.from(JSON.stringify({ vencode_tag: "dash_audio_only_track" })).toString("base64");
  const audio1Url = `https://scontent.cdninstagram.com/o1/v/t2/f2/m69/track.mp4?EFG=${audio1Efg.replace(/\+/g, " ")}&oh=sig`;
  const audioOnlyUrl = `https://scontent.cdninstagram.com/o1/v/t2/f2/m69/track2.mp4?efg=${encodeURIComponent(audioOnlyEfg)}&oh=sig`;
  assert.equal(isInstagramAudioOnlyUrl(audio1Url), true);
  assert.equal(classifyMediaUrl(audio1Url, "video/mp4"), null);
  assert.equal(isInstagramAudioOnlyUrl(audioOnlyUrl), true);
  assert.equal(classifyMediaUrl(audioOnlyUrl, "video/mp4"), null);

  // Valid progressive MP4 remains downloadable
  const progressiveUrl = "https://scontent.cdninstagram.com/v/t50.2886-16/progressive_clip.mp4?oh=sig&oe=6AF1457A";
  assert.equal(isInstagramAudioOnlyUrl(progressiveUrl), false);
  assert.equal(classifyMediaUrl(progressiveUrl, "video/mp4")?.downloadable, true);
});

test("overlay never presents audio-only DASH track as MP4 and resists out-of-order audio/video arrivals", async () => {
  const harness = await createContentScriptHarness();
  const video = new harness.MockVideo({ paused: false });
  video.currentSrc = "blob:https://www.instagram.com/reel-1920p";
  video.src = video.currentSrc;
  video.videoWidth = 1080;
  video.videoHeight = 1920;
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  const audioEfg = Buffer.from(JSON.stringify({ vencode_tag: "ig_dash_audio1_vbr" })).toString("base64");
  const audioM78Url = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m78/audio.mp4?efg=${encodeURIComponent(audioEfg)}&oh=sig`;
  const videoM367Efg = Buffer.from(JSON.stringify({ vencode_tag: "xpv_progressive.1080p_avc1" })).toString("base64");
  const videoM367Url = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/video.mp4?efg=${encodeURIComponent(videoM367Efg)}&oh=sig`;

  // Audio-only track arrives FIRST -> overlay must NOT be created for it.
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: audioM78Url,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 0);

  // Valid /m367/ video track arrives SECOND -> attaches cleanly with video URL.
  harness.document.dispatchEvent({
    type: "fluxnet:mse-video-source",
    detail: { blobUrl: video.currentSrc, mediaUrl: videoM367Url },
  });
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: videoM367Url,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 1);
  assert.equal(harness.hosts[0]._shadow.querySelector(".quality").value, videoM367Url);

  // Another video's audio-only track arrives AFTER valid video -> MUST NOT replace valid video!
  const otherAudioUrl = "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m78/other_audio.mp4?oh=sig2";
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: otherAudioUrl,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 1);
  assert.equal(harness.hosts[0]._shadow.querySelector(".quality").value, videoM367Url);

  // Clicking Download sends the exact /m367/ video URL, never an audio track.
  const startButton = harness.hosts[0]._shadow.querySelector(".start");
  await startButton.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  const downloadMsg = harness.sentMessages.filter((m) => m.type === "fluxnet:video-download").at(-1);
  assert.equal(downloadMsg.url, videoM367Url);
  assert.equal(downloadMsg.sourceId, `mp4:${videoM367Url}`);
});

test("Instagram MSE bridge correlates exact blob URLs to fetched MP4s and blocks preloaded wrong-video hijacks", async () => {
  const bridgeSource = await readFile(new URL("../instagram-mse-bridge.js", import.meta.url), "utf8");
  const harness = await createContentScriptHarness();

  // Build a minimal MAIN-world MSE + fetch environment wired to the same document event bus.
  let nextBlobId = 1;
  class MockSourceBuffer {
    appendBuffer() {}
  }
  class MockMediaSource {
    addSourceBuffer() {
      return new MockSourceBuffer();
    }
  }
  const makeMp4Chunk = (marker) => {
    // 24-byte identical ftyp box + 64-byte unique moov box (realistic Instagram fMP4 init segment)
    const buf = new Uint8Array(88);
    buf.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x35], 0); // identical ftyp
    buf.set([0, 0, 0, 64, 0x6d, 0x6f, 0x6f, 0x76], 24); // moov box
    buf.fill(marker, 32, 88);
    return buf;
  };
  const chunkA = makeMp4Chunk(0xAA);
  const chunkB = makeMp4Chunk(0xBB);
  const audioChunk = makeMp4Chunk(0xCC);
  const urlA = "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/reel_a.mp4?bytestart=0&byteend=63&oh=sigA";
  const urlB = "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/reel_b.mp4?bytestart=0&byteend=63&oh=sigB";
  const audioUrl = "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m78/audio_a.mp4?oh=sigAud";
  const normalizedUrlA = "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/reel_a.mp4?oh=sigA";
  const normalizedUrlB = "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/reel_b.mp4?oh=sigB";

  const makeMockResponse = (url, bytes, contentType = "video/mp4") => {
    const resp = {
      ok: true,
      url,
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? contentType : null) },
      clone: () => makeMockResponse(url, bytes, contentType),
      arrayBuffer: async () => bytes.slice().buffer,
    };
    return resp;
  };

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const mainContext = {
    location: { href: "https://www.instagram.com/reels/" },
    URL: Object.assign(URL, {
      createObjectURL: () => `blob:https://www.instagram.com/mse-blob-${nextBlobId++}`,
    }),
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    CustomEvent: MockCustomEvent,
    document: harness.document,
    Uint8Array,
    ArrayBuffer,
    fetch: async (url) => {
      if (url === urlA) return makeMockResponse(urlA, chunkA);
      if (url === urlB) return makeMockResponse(urlB, chunkB);
      return makeMockResponse(audioUrl, audioChunk, "audio/mp4");
    },
  };
  new Script(bridgeSource, { filename: "instagram-mse-bridge.js" }).runInContext(createContext(mainContext));

  // Two <video> elements: Video A is playing, Video B is paused/preloading.
  const msA = new mainContext.MediaSource();
  const blobA = mainContext.URL.createObjectURL(msA);
  const sbVideoA = msA.addSourceBuffer('video/mp4; codecs="avc1.64001f"');
  const sbAudioA = msA.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');

  const msB = new mainContext.MediaSource();
  const blobB = mainContext.URL.createObjectURL(msB);
  const sbVideoB = msB.addSourceBuffer('video/mp4; codecs="avc1.64001f"');

  const videoA = new harness.MockVideo({ paused: false });
  videoA.currentSrc = blobA;
  videoA.src = blobA;
  const videoB = new harness.MockVideo({ paused: true });
  videoB.currentSrc = blobB;
  videoB.src = blobB;
  harness.videos.push(videoA, videoB);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [videoA, videoB] }]);

  // Instagram preloads Video B BEFORE Video A's bytes are appended, and webRequest confirms Video B first!
  await mainContext.fetch(urlB);
  await Promise.resolve();
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: normalizedUrlB,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  // CRITICAL: Because MSE bridge is active and blobA is NOT mapped to urlB, Video B MUST NOT hijack playing Video A!
  assert.equal(harness.hosts.length, 0);

  // Audio chunk appended to Video A's audio SourceBuffer must be ignored.
  await mainContext.fetch(audioUrl);
  await Promise.resolve();
  sbAudioA.appendBuffer(audioChunk.slice());
  assert.equal(harness.hosts.length, 0);

  // Now Video A fetches and appends its own video chunk -> exact blobA -> urlA mapping!
  await mainContext.fetch(urlA);
  await Promise.resolve();
  sbVideoA.appendBuffer(chunkA.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: normalizedUrlA,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 1);
  assert.equal(harness.hosts[0]._shadow.querySelector(".quality").value, normalizedUrlA);

  // Now Video B appends its own video chunk -> exact blobB -> urlB mapping!
  sbVideoB.appendBuffer(chunkB.slice());
  assert.equal(harness.hosts.length, 2);
  assert.equal(harness.hosts[0]._shadow.querySelector(".quality").value, normalizedUrlA);
  assert.equal(harness.hosts[1]._shadow.querySelector(".quality").value, normalizedUrlB);
});

test("6-video synthetic Instagram feed with identical ftyp headers and out-of-order preloads downloads exact Video 1, 3, and 5", async () => {
  const bridgeSource = await readFile(new URL("../instagram-mse-bridge.js", import.meta.url), "utf8");
  const harness = await createContentScriptHarness();

  let nextBlobId = 1;
  class MockSourceBuffer {
    appendBuffer() {}
  }
  class MockMediaSource {
    addSourceBuffer() {
      return new MockSourceBuffer();
    }
  }
  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  // All 6 Instagram videos share the EXACT SAME 24-byte ftyp header ('iso5'/'dash'),
  // differing only inside their moov/mdat content (realistic Instagram fMP4 behavior).
  const sharedFtyp = [
    0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x35, 0, 0, 0, 1,
    0x69, 0x73, 0x6f, 0x35, 0x64, 0x61, 0x73, 0x68,
  ];
  const makeInitForVideo = (id) => {
    const buf = new Uint8Array(96);
    buf.set(sharedFtyp, 0);
    buf.set([0, 0, 0, 72, 0x6d, 0x6f, 0x6f, 0x76], 24); // moov box (72 bytes)
    buf.fill(id * 17, 32, 96);
    return buf;
  };
  const makeCollidingInit = () => {
    const buf = new Uint8Array(96);
    buf.set(sharedFtyp, 0);
    buf.set([0, 0, 0, 72, 0x6d, 0x6f, 0x6f, 0x76], 24);
    buf.fill(0x55, 32, 96);
    return buf;
  };

  const feedItems = [1, 2, 3, 4, 5, 6].map((n) => ({
    n,
    rawUrl: `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/feed_video_${n}.mp4?bytestart=0&byteend=95&oh=sig${n}`,
    normalizedUrl: `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/feed_video_${n}.mp4?oh=sig${n}`,
    initBytes: makeInitForVideo(n),
  }));
  const collidingA = "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/collide_a.mp4?oh=c1";
  const collidingB = "https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/collide_b.mp4?oh=c2";

  const makeMockResponse = (url, bytes) => ({
    ok: true,
    url,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "video/mp4" : null) },
    clone: () => makeMockResponse(url, bytes),
    arrayBuffer: async () => bytes.slice().buffer,
  });

  const mainContext = {
    location: { href: "https://www.instagram.com/" },
    URL: Object.assign(URL, {
      createObjectURL: () => `blob:https://www.instagram.com/feed-blob-${nextBlobId++}`,
    }),
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    CustomEvent: MockCustomEvent,
    document: harness.document,
    Uint8Array,
    ArrayBuffer,
    fetch: async (url) => {
      const found = feedItems.find((item) => item.rawUrl === url);
      if (found) return makeMockResponse(url, found.initBytes);
      return makeMockResponse(url, makeCollidingInit());
    },
  };
  new Script(bridgeSource, { filename: "instagram-mse-bridge.js" }).runInContext(createContext(mainContext));

  // Create 6 DOM <video> elements in feed order, with scrambled preload order [3, 5, 6, 1, 4, 2].
  const players = feedItems.map((item) => {
    const ms = new mainContext.MediaSource();
    const blobUrl = mainContext.URL.createObjectURL(ms);
    const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.64001f"');
    const video = new harness.MockVideo({ paused: item.n !== 1 });
    video.currentSrc = blobUrl;
    video.src = blobUrl;
    harness.videos.push(video);
    return { ...item, ms, blobUrl, sb, video };
  });
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: players.map((p) => p.video) }]);

  // Scrambled fetch + webRequest confirmation order (Video 3, 5, 6 preload BEFORE Video 1!).
  const arrivalOrder = [2, 4, 5, 0, 3, 1]; // indices -> videos 3, 5, 6, 1, 4, 2
  for (const idx of arrivalOrder) {
    const p = players[idx];
    await mainContext.fetch(p.rawUrl);
    await Promise.resolve();
    harness.runtimeListeners[0]({
      type: "fluxnet:resource-confirmed",
      url: p.normalizedUrl,
      mediaType: "mp4",
      mimeType: "video/mp4",
      downloadable: true,
    });
  }
  // Before any appendBuffer runs, ZERO overlays may be guessed!
  assert.equal(harness.hosts.length, 0);

  // Append each video's init bytes to its own SourceBuffer in out-of-order sequence.
  const appendOrder = [0, 2, 4, 1, 3, 5]; // videos 1, 3, 5, 2, 4, 6
  const hostByVideoNum = new Map();
  for (const idx of appendOrder) {
    const p = players[idx];
    const before = harness.hosts.length;
    p.sb.appendBuffer(p.initBytes.slice());
    assert.equal(harness.hosts.length, before + 1);
    hostByVideoNum.set(p.n, harness.hosts[harness.hosts.length - 1]);
  }

  // Click Download on Video 1, Video 3, and Video 5 -> each MUST send its own exact URL!
  for (const targetNum of [1, 3, 5]) {
    const host = hostByVideoNum.get(targetNum);
    const expectedUrl = players[targetNum - 1].normalizedUrl;
    const startBtn = host._shadow.querySelector(".start");
    assert.equal(startBtn.disabled, false);
    await startBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
    const msg = harness.sentMessages.filter((m) => m.type === "fluxnet:video-download").at(-1);
    assert.equal(msg.url, expectedUrl);
    assert.equal(msg.sourceId, `mp4:${expectedUrl}`);
  }

  // Collision poisoning fail-closed check: two different URLs with identical moov bytes must poison the key.
  await mainContext.fetch(collidingA);
  await mainContext.fetch(collidingB);
  await Promise.resolve();
  const msCollide = new mainContext.MediaSource();
  const blobCollide = mainContext.URL.createObjectURL(msCollide);
  const sbCollide = msCollide.addSourceBuffer('video/mp4; codecs="avc1.64001f"');
  const videoCollide = new harness.MockVideo({ paused: false });
  videoCollide.currentSrc = blobCollide;
  videoCollide.src = blobCollide;
  harness.videos.push(videoCollide);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [videoCollide] }]);
  const hostsBeforeCollide = harness.hosts.length;
  sbCollide.appendBuffer(makeCollidingInit());
  assert.equal(harness.hosts.length, hostsBeforeCollide);
});

test("MediaSource reuse across posts invalidates stale mapping on SourceBuffer reset and updates overlay on newer generation", async () => {
  const bridgeSource = await readFile(new URL("../instagram-mse-bridge.js", import.meta.url), "utf8");
  const harness = await createContentScriptHarness();

  class MockSourceBuffer {
    appendBuffer() {}
    abort() {}
    remove() {}
  }
  class MockMediaSource {
    addSourceBuffer() {
      return new MockSourceBuffer();
    }
  }
  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const makeInit = (seed) => {
    const buf = new Uint8Array(96);
    buf.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x35], 0);
    buf.set([0, 0, 0, 72, 0x6d, 0x6f, 0x6f, 0x76], 24);
    buf.fill(seed, 32, 96);
    return buf;
  };
  const init1 = makeInit(0x21);
  const init2 = makeInit(0x42);
  const url1 = "https://scontent.cdninstagram.com/v/t50.2886-16/post_one.mp4?oh=sig1";
  const url2 = "https://scontent.cdninstagram.com/v/t50.2886-16/post_two.mp4?oh=sig2";

  const makeMockResponse = (url, bytes) => ({
    ok: true,
    url,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "video/mp4" : null) },
    clone: () => makeMockResponse(url, bytes),
    arrayBuffer: async () => bytes.slice().buffer,
  });

  const mainContext = {
    location: { href: "https://www.instagram.com/" },
    URL: Object.assign(URL, {
      createObjectURL: () => "blob:https://www.instagram.com/reused-ms-blob",
      revokeObjectURL: () => {},
    }),
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    CustomEvent: MockCustomEvent,
    TextDecoder,
    queueMicrotask,
    atob,
    document: harness.document,
    Uint8Array,
    ArrayBuffer,
    fetch: async (url) => makeMockResponse(url, url === url1 ? init1 : init2),
  };
  new Script(bridgeSource, { filename: "instagram-mse-bridge.js" }).runInContext(createContext(mainContext));

  const ms = new mainContext.MediaSource();
  const sameBlobUrl = mainContext.URL.createObjectURL(ms);
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.64001f"');

  const video = new harness.MockVideo({ paused: false });
  video.currentSrc = sameBlobUrl;
  video.src = sameBlobUrl;
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  // Post 1 loads into MediaSource.
  await mainContext.fetch(url1);
  await Promise.resolve();
  sb.appendBuffer(init1.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: url1,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 1);
  const host = harness.hosts[0];
  assert.equal(host._shadow.querySelector(".quality").value, url1);

  // SourceBuffer.remove(0, Infinity) resets the MediaSource -> stale url1 MUST be invalidated immediately!
  sb.remove(0, 60);
  const startBtn = host._shadow.querySelector(".start");
  assert.equal(startBtn.disabled, true);
  const handoffsBeforeResetClick = harness.sentMessages.filter((m) => m.type === "fluxnet:video-download").length;
  await startBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  assert.equal(harness.sentMessages.filter((m) => m.type === "fluxnet:video-download").length, handoffsBeforeResetClick);

  // Post 2 loads into the SAME MediaSource & SAME blob URL (newer generation) -> overlay updates to url2!
  await mainContext.fetch(url2);
  await Promise.resolve();
  sb.appendBuffer(init2.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: url2,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(host._shadow.querySelector(".quality").value, url2);
  assert.equal(startBtn.disabled, false);

  // Two clicks on Post 2 generate distinct handoffIds while downloading exact url2.
  await startBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  await startBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  const downloads = harness.sentMessages.filter((m) => m.type === "fluxnet:video-download");
  assert.equal(downloads.length, 2);
  assert.equal(downloads[0].url, url2);
  assert.equal(downloads[1].url, url2);
  assert.ok(downloads[0].handoffId);
  assert.ok(downloads[1].handoffId);
  assert.notEqual(downloads[0].handoffId, downloads[1].handoffId);
});

test("rejects download when post shortcode drifts before clicking or when MSE mapping becomes ambiguous", async () => {
  const harness = await createContentScriptHarness();
  let currentShortcode = "C8PostAlpha";
  const article = {
    querySelectorAll: () => [{
      href: `https://www.instagram.com/alice/reel/${currentShortcode}/`,
      getAttribute: () => `/alice/reel/${currentShortcode}/`,
    }],
    querySelector: () => null,
  };
  const video = new harness.MockVideo({ paused: false });
  video.currentSrc = "blob:https://www.instagram.com/shortcode-check-blob";
  video.src = video.currentSrc;
  video.closest = (selector) => (selector === "article" ? article : null);
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  const urlAlpha = "https://scontent.cdninstagram.com/v/t50.2886-16/alpha.mp4?oh=sigA";
  harness.document.dispatchEvent({
    type: "fluxnet:mse-video-source",
    detail: { blobUrl: video.currentSrc, mediaUrl: urlAlpha, generation: 1, trackKind: "muxed" },
  });
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: urlAlpha,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 1);
  const host = harness.hosts[0];
  const startBtn = host._shadow.querySelector(".start");
  assert.equal(startBtn.disabled, false);

  // Virtualized feed swaps the enclosing article's shortcode to PostBeta before click!
  currentShortcode = "C8PostBeta";
  await startBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  assert.equal(harness.sentMessages.filter((m) => m.type === "fluxnet:video-download").length, 0);
  assert.equal(startBtn.disabled, true);
  assert.match(host._shadow.querySelector(".status").textContent, /Instagram post changed/i);
});

test("rejects confirmed video-only DASH tracks without audio while keeping muxed MP4 downloadable", async () => {
  const bridgeSource = await readFile(new URL("../instagram-mse-bridge.js", import.meta.url), "utf8");
  const harness = await createContentScriptHarness();

  class MockSourceBuffer {
    appendBuffer() {}
  }
  class MockMediaSource {
    addSourceBuffer() {
      return new MockSourceBuffer();
    }
  }
  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const dashVp9Efg = Buffer.from(JSON.stringify({
    vencode_tag: "ig-xpvds.clips.c2-C3.dash_vp9-basic-gen2-hfr_1080p",
    xpv_asset_id: 999111222,
  })).toString("base64");
  const dashVideoOnlyUrl = `https://instagram.fdac5-2.fna.fbcdn.net/o1/v/t2/f2/m367/vp9_video.mp4?efg=${encodeURIComponent(dashVp9Efg)}&oh=sigV`;
  const initBuf = new Uint8Array(96);
  initBuf.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x35], 0);
  initBuf.set([0, 0, 0, 72, 0x6d, 0x6f, 0x6f, 0x76], 24);
  initBuf.fill(0x77, 32, 96);

  const makeMockResponse = (url, bytes) => ({
    ok: true,
    url,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "video/mp4" : null) },
    clone: () => makeMockResponse(url, bytes),
    arrayBuffer: async () => bytes.slice().buffer,
  });

  let blobSeq = 0;
  let nextFetchBytes = initBuf;
  const mainContext = {
    location: { href: "https://www.instagram.com/reels/" },
    URL: Object.assign(URL, {
      createObjectURL: () => `blob:https://www.instagram.com/split-or-muxed-${++blobSeq}`,
    }),
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    CustomEvent: MockCustomEvent,
    TextDecoder,
    queueMicrotask,
    atob,
    document: harness.document,
    Uint8Array,
    ArrayBuffer,
    fetch: async (url) => makeMockResponse(url, nextFetchBytes),
  };
  new Script(bridgeSource, { filename: "instagram-mse-bridge.js" }).runInContext(createContext(mainContext));

  // MediaSource has BOTH video/mp4 (vp09) AND separate audio/mp4 SourceBuffers -> split DASH!
  const ms = new mainContext.MediaSource();
  const blobUrl = mainContext.URL.createObjectURL(ms);
  const sbVideo = ms.addSourceBuffer('video/mp4; codecs="vp09.00.31.08"');
  ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');

  const video = new harness.MockVideo({ paused: false });
  video.currentSrc = blobUrl;
  video.src = blobUrl;
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  await mainContext.fetch(dashVideoOnlyUrl);
  await Promise.resolve();
  sbVideo.appendBuffer(initBuf.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: dashVideoOnlyUrl,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });

  // Part 13: Video-only DASH overlay populates website-video (yt-dlp + FFmpeg merge) AND video-only fallback
  // (never empty dropdowns) and enables Download with a clear video-only DASH status message.
  assert.equal(harness.hosts.length, 1);
  const host = harness.hosts[0];
  const startBtn = host._shadow.querySelector(".start");
  const formatSelect = host._shadow.querySelector(".format");
  const qualitySelect = host._shadow.querySelector(".quality");
  assert.equal(startBtn.disabled, false);
  assert.ok(formatSelect.children.length >= 1, "format dropdown must never be empty");
  assert.ok(qualitySelect.children.length >= 1, "available source dropdown must never be empty");
  assert.ok(
    formatSelect.value === "website-video" || formatSelect.value === "video-only",
    `expected website-video or video-only format, got ${formatSelect.value}`,
  );
  assert.match(host._shadow.querySelector(".status").textContent, /Video-only DASH detected in browser/i);

  // Meanwhile, a progressive muxed MP4 on a second MediaSource (single muxed video+audio SourceBuffer) stays downloadable.
  const muxedEfg = Buffer.from(JSON.stringify({
    vencode_tag: "xpv_progressive.instagram.c1.1080p_avc1",
    xpv_asset_id: 999333444,
  })).toString("base64");
  const muxedMp4Url = `https://instagram.fdac5-2.fna.fbcdn.net/o1/v/t2/f2/m367/muxed_video.mp4?efg=${encodeURIComponent(muxedEfg)}&oh=sigM`;
  const muxedBuf = new Uint8Array(96);
  muxedBuf.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0);
  muxedBuf.set([0, 0, 0, 72, 0x6d, 0x6f, 0x6f, 0x76], 24);
  muxedBuf.fill(0x88, 32, 96);
  nextFetchBytes = muxedBuf;
  const msMuxed = new mainContext.MediaSource();
  const muxedBlobUrl = mainContext.URL.createObjectURL(msMuxed);
  const sbMuxed = msMuxed.addSourceBuffer('video/mp4; codecs="avc1.64001f, mp4a.40.2"');
  const muxedVideo = new harness.MockVideo({ paused: false });
  muxedVideo.currentSrc = muxedBlobUrl;
  muxedVideo.src = muxedBlobUrl;
  harness.videos.push(muxedVideo);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [muxedVideo] }]);
  await mainContext.fetch(muxedMp4Url);
  await Promise.resolve();
  sbMuxed.appendBuffer(muxedBuf.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: muxedMp4Url,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 2);
  assert.equal(harness.hosts[1]._shadow.querySelector(".start").disabled, false);
});

test("playback methods pass through safely even when MSE instrumentation encounters internal errors", async () => {
  const bridgeSource = await readFile(new URL("../instagram-mse-bridge.js", import.meta.url), "utf8");
  const nativeCalls = [];

  class MockSourceBuffer {
    appendBuffer(data) {
      nativeCalls.push(["appendBuffer", data.byteLength]);
      return "append-ok";
    }
    abort() {
      nativeCalls.push(["abort"]);
      return "abort-ok";
    }
    remove(start, end) {
      nativeCalls.push(["remove", start, end]);
      return "remove-ok";
    }
  }
  class MockMediaSource {
    addSourceBuffer(mime) {
      nativeCalls.push(["addSourceBuffer", mime]);
      return new MockSourceBuffer();
    }
  }

  // Hostile document whose dispatchEvent always throws to simulate instrumentation failure.
  const throwingDocument = {
    documentElement: null,
    addEventListener() {},
    dispatchEvent() {
      throw new Error("Simulated DOM event failure");
    },
  };
  const brokenContext = {
    location: { href: "https://www.instagram.com/" },
    URL: Object.assign(function BrokenURL() { throw new Error("Simulated URL parser failure"); }, {
      createObjectURL: () => {
        nativeCalls.push(["createObjectURL"]);
        return "blob:https://www.instagram.com/safe-passthrough";
      },
      revokeObjectURL: (u) => {
        nativeCalls.push(["revokeObjectURL", u]);
      },
    }),
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    CustomEvent: class { constructor() { throw new Error("CustomEvent failure"); } },
    document: throwingDocument,
    Uint8Array,
    ArrayBuffer,
    fetch: async (url) => {
      nativeCalls.push(["fetch", url]);
      return { ok: true, status: 200 };
    },
  };

  new Script(bridgeSource, { filename: "instagram-mse-bridge.js" }).runInContext(createContext(brokenContext));

  const ms = new brokenContext.MediaSource();
  const blobUrl = brokenContext.URL.createObjectURL(ms);
  assert.equal(blobUrl, "blob:https://www.instagram.com/safe-passthrough");
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1"');
  assert.equal(sb.appendBuffer(new Uint8Array(64)), "append-ok");
  assert.equal(sb.abort(), "abort-ok");
  assert.equal(sb.remove(0, 10), "remove-ok");
  brokenContext.URL.revokeObjectURL(blobUrl);
  const resp = await brokenContext.fetch("https://scontent.cdninstagram.com/v/t50/clip.mp4");
  assert.equal(resp.ok, true);
  assert.equal(nativeCalls.length, 7);
});

function buildMp4Atom(type, payloadBytes) {
  const payload = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes);
  const total = 8 + payload.byteLength;
  const out = new Uint8Array(total);
  out[0] = (total >>> 24) & 0xff;
  out[1] = (total >>> 16) & 0xff;
  out[2] = (total >>> 8) & 0xff;
  out[3] = total & 0xff;
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const a of arrays) {
    out.set(a, pos);
    pos += a.byteLength;
  }
  return out;
}

// Builds a spec-compliant ISO BMFF initialization segment (ftyp + moov/trak/mdia/hdlr)
// with exact handler_type boxes ('vide' and/or 'soun') and a unique content seed.
function buildIsoBmffInitSegment(handlerTypes, seedByte = 0x11) {
  const ftyp = buildMp4Atom("ftyp", [
    0x69, 0x73, 0x6f, 0x35, 0, 0, 0, 1,
    0x69, 0x73, 0x6f, 0x35, 0x64, 0x61, 0x73, 0x68,
  ]);
  const traks = handlerTypes.map((handler, idx) => {
    // FullBox hdlr: version/flags (4B) + pre_defined (4B) + handler_type (4B) + reserved/name (16B)
    const hdlrBody = new Uint8Array(28);
    for (let i = 0; i < 4; i += 1) {
      hdlrBody[8 + i] = handler.charCodeAt(i);
    }
    hdlrBody.fill((seedByte + idx * 13) & 0xff, 12, 28);
    const hdlr = buildMp4Atom("hdlr", hdlrBody);
    const mdhdBody = new Uint8Array(24).fill((seedByte + idx * 7) & 0xff);
    const mdia = buildMp4Atom("mdia", concatBytes(buildMp4Atom("mdhd", mdhdBody), hdlr));
    return buildMp4Atom("trak", mdia);
  });
  const mvhd = buildMp4Atom("mvhd", new Uint8Array(32).fill(seedByte));
  const moov = buildMp4Atom("moov", concatBytes(mvhd, ...traks));
  return concatBytes(ftyp, moov);
}

test("MP4 moov/trak/mdia/hdlr ground-truth distinguishes muxed, video-only, and audio-only streams", async () => {
  const bridgeSource = await readFile(new URL("../instagram-mse-bridge.js", import.meta.url), "utf8");
  const harness = await createContentScriptHarness();

  class MockSourceBuffer {
    appendBuffer() {}
  }
  class MockMediaSource {
    constructor() {
      this.sourceBuffers = [];
    }
    addSourceBuffer() {
      const sb = new MockSourceBuffer();
      this.sourceBuffers.push(sb);
      return sb;
    }
  }
  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  // 1. Muxed init ('vide' + 'soun') with a misleading dash_vp9 efg AND separate audio SourceBuffer -> hdlr proves MUXED!
  const misleadingDashEfg = Buffer.from(JSON.stringify({
    vencode_tag: "ig-xpvds.clips.c2-C3.dash_vp9-basic-gen2-hfr_1080p",
    xpv_asset_id: 700001,
  })).toString("base64");
  const muxedUrl = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/hdlr_muxed.mp4?efg=${encodeURIComponent(misleadingDashEfg)}&oh=s1`;
  const muxedInit = buildIsoBmffInitSegment(["vide", "soun"], 0x31);

  // 2. Video-only init ('vide' only) WITHOUT any efg or audio SourceBuffer -> hdlr proves VIDEO-ONLY!
  const bareVideoOnlyUrl = "https://scontent.cdninstagram.com/v/t50.2886-16/hdlr_vide_only.mp4?oh=s2";
  const videoOnlyInit = buildIsoBmffInitSegment(["vide"], 0x52);

  // 3. Audio-only init ('soun' only) on a /m69/ .mp4 path WITHOUT /m78/ or audio efg -> hdlr proves AUDIO-ONLY!
  const disguisedAudioUrl = "https://scontent.cdninstagram.com/o1/v/t2/f2/m69/hdlr_soun_only.mp4?oh=s3";
  const audioOnlyInit = buildIsoBmffInitSegment(["soun"], 0x73);

  const bytesByUrl = new Map([
    [muxedUrl, muxedInit],
    [bareVideoOnlyUrl, videoOnlyInit],
    [disguisedAudioUrl, audioOnlyInit],
  ]);
  const makeMockResponse = (url, bytes) => ({
    ok: true,
    url,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "video/mp4" : null) },
    clone: () => makeMockResponse(url, bytes),
    arrayBuffer: async () => bytes.slice().buffer,
  });

  let blobCounter = 0;
  const mainContext = {
    location: { href: "https://www.instagram.com/reels/" },
    URL: Object.assign(URL, {
      createObjectURL: () => `blob:https://www.instagram.com/hdlr-blob-${++blobCounter}`,
    }),
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    CustomEvent: MockCustomEvent,
    TextDecoder,
    queueMicrotask,
    atob,
    document: harness.document,
    Uint8Array,
    ArrayBuffer,
    fetch: async (url) => makeMockResponse(url, bytesByUrl.get(url)),
  };
  new Script(bridgeSource, { filename: "instagram-mse-bridge.js" }).runInContext(createContext(mainContext));

  // Case 1: Disguised audio-only ('soun') must NEVER create an overlay or mapping even if appended to a video SourceBuffer.
  const msAudio = new mainContext.MediaSource();
  const blobAudio = mainContext.URL.createObjectURL(msAudio);
  const sbDisguised = msAudio.addSourceBuffer('video/mp4; codecs="avc1.64001f"');
  const vidAudio = new harness.MockVideo({ paused: false });
  vidAudio.currentSrc = blobAudio;
  vidAudio.src = blobAudio;
  harness.videos.push(vidAudio);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [vidAudio] }]);
  await mainContext.fetch(disguisedAudioUrl);
  await Promise.resolve();
  sbDisguised.appendBuffer(audioOnlyInit.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: disguisedAudioUrl,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 0);

  // Case 2: Ground-truth muxed ('vide' + 'soun') stays downloadable despite dash_vp9 tag + audio SourceBuffer!
  const msMuxed = new mainContext.MediaSource();
  const blobMuxed = mainContext.URL.createObjectURL(msMuxed);
  const sbMuxed = msMuxed.addSourceBuffer('video/mp4; codecs="vp09.00.31.08"');
  msMuxed.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const vidMuxed = new harness.MockVideo({ paused: false });
  vidMuxed.currentSrc = blobMuxed;
  vidMuxed.src = blobMuxed;
  harness.videos.push(vidMuxed);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [vidMuxed] }]);
  await mainContext.fetch(muxedUrl);
  await Promise.resolve();
  sbMuxed.appendBuffer(muxedInit.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: muxedUrl,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 1);
  assert.equal(harness.hosts[0]._shadow.querySelector(".start").disabled, false);

  // Case 3: Ground-truth video-only ('vide' without 'soun') is rejected even without efg or separate audio buffer!
  const msVidOnly = new mainContext.MediaSource();
  const blobVidOnly = mainContext.URL.createObjectURL(msVidOnly);
  const sbVidOnly = msVidOnly.addSourceBuffer('video/mp4; codecs="avc1.64001f"');
  const vidOnlyEl = new harness.MockVideo({ paused: false });
  vidOnlyEl.currentSrc = blobVidOnly;
  vidOnlyEl.src = blobVidOnly;
  harness.videos.push(vidOnlyEl);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [vidOnlyEl] }]);
  await mainContext.fetch(bareVideoOnlyUrl);
  await Promise.resolve();
  sbVidOnly.appendBuffer(videoOnlyInit.slice());
  assert.equal(harness.hosts.length, 2);
  assert.equal(harness.hosts[1]._shadow.querySelector(".start").disabled, true);
  assert.match(harness.hosts[1]._shadow.querySelector(".status").textContent, /video-only DASH stream without audio/i);
  assert.equal(
    harness.sentMessages.some((m) => m.type === "fluxnet:media-video-only" && m.url === bareVideoOnlyUrl),
    true,
  );
});

test("MediaSource audio-buffer state resets cleanly on removeSourceBuffer and generation reuse", async () => {
  const bridgeSource = await readFile(new URL("../instagram-mse-bridge.js", import.meta.url), "utf8");
  const harness = await createContentScriptHarness();

  class MockSourceBuffer {
    appendBuffer() {}
    remove() {}
  }
  class MockMediaSource {
    constructor() {
      this.sourceBuffers = [];
    }
    addSourceBuffer() {
      const sb = new MockSourceBuffer();
      this.sourceBuffers.push(sb);
      return sb;
    }
    removeSourceBuffer(sb) {
      const idx = this.sourceBuffers.indexOf(sb);
      if (idx >= 0) this.sourceBuffers.splice(idx, 1);
    }
  }
  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  // Synthetic non-hdlr fragments to test fallback audio-buffer state specifically.
  const makeFragment = (seed) => {
    const moof = buildMp4Atom("moof", new Uint8Array(32).fill(seed));
    const mdat = buildMp4Atom("mdat", new Uint8Array(32).fill(seed ^ 0x5a));
    return concatBytes(moof, mdat);
  };
  const dashEfg1 = Buffer.from(JSON.stringify({ vencode_tag: "ig.dash_vp9_1080p", xpv_asset_id: 81001 })).toString("base64");
  const dashEfg2 = Buffer.from(JSON.stringify({ vencode_tag: "ig.dash_avc1_720p", xpv_asset_id: 81002 })).toString("base64");
  const url1 = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/p1.mp4?efg=${encodeURIComponent(dashEfg1)}&oh=1`;
  const url2 = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/p2.mp4?efg=${encodeURIComponent(dashEfg2)}&oh=2`;
  const frag1 = makeFragment(0x14);
  const frag2 = makeFragment(0x28);

  const makeMockResponse = (url, bytes) => ({
    ok: true,
    url,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "video/mp4" : null) },
    clone: () => makeMockResponse(url, bytes),
    arrayBuffer: async () => bytes.slice().buffer,
  });

  const mainContext = {
    location: { href: "https://www.instagram.com/reels/" },
    URL: Object.assign(URL, { createObjectURL: () => "blob:https://www.instagram.com/pooled-audio-reset" }),
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    CustomEvent: MockCustomEvent,
    TextDecoder,
    queueMicrotask,
    atob,
    document: harness.document,
    Uint8Array,
    ArrayBuffer,
    fetch: async (url) => makeMockResponse(url, url === url1 ? frag1 : frag2),
  };
  new Script(bridgeSource, { filename: "instagram-mse-bridge.js" }).runInContext(createContext(mainContext));

  const ms = new mainContext.MediaSource();
  const blobUrl = mainContext.URL.createObjectURL(ms);
  const sbVideo = ms.addSourceBuffer('video/mp4; codecs="vp09.00.31.08"');
  const sbAudio = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');

  const video = new harness.MockVideo({ paused: false });
  video.currentSrc = blobUrl;
  video.src = blobUrl;
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  // Post 1 has active separate audio buffer -> classified video-only.
  await mainContext.fetch(url1);
  await Promise.resolve();
  sbVideo.appendBuffer(frag1.slice());
  assert.equal(harness.hosts.length, 1);
  assert.equal(harness.hosts[0]._shadow.querySelector(".start").disabled, true);

  // Remove audio SourceBuffer and reset video SourceBuffer for Post 2 -> hasAudioBuffer MUST reset to false!
  ms.removeSourceBuffer(sbAudio);
  sbVideo.remove(0, 30);
  await mainContext.fetch(url2);
  await Promise.resolve();
  sbVideo.appendBuffer(frag2.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: url2,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts[0]._shadow.querySelector(".start").disabled, false);
  assert.equal(harness.hosts[0]._shadow.querySelector(".quality").value, url2);
});

test("same-Reel loop and ABR quality switch recover cleanly after SourceBuffer reset while keeping ambiguous appends fail-closed", async () => {
  const bridgeSource = await readFile(new URL("../instagram-mse-bridge.js", import.meta.url), "utf8");
  const harness = await createContentScriptHarness();

  class MockSourceBuffer {
    appendBuffer() {}
    abort() {}
    remove() {}
  }
  class MockMediaSource {
    addSourceBuffer() {
      return new MockSourceBuffer();
    }
  }
  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const efg540 = Buffer.from(JSON.stringify({ vencode_tag: "xpv_progressive.540p", xpv_asset_id: 555777 })).toString("base64");
  const efg1080 = Buffer.from(JSON.stringify({ vencode_tag: "xpv_progressive.1080p", xpv_asset_id: 555777 })).toString("base64");
  const url540 = `https://scontent.cdninstagram.com/v/t50.2886-16/reel_540.mp4?efg=${encodeURIComponent(efg540)}&oh=s540`;
  const url1080 = `https://scontent.cdninstagram.com/v/t50.2886-16/reel_1080.mp4?efg=${encodeURIComponent(efg1080)}&oh=s1080`;
  const init540 = buildIsoBmffInitSegment(["vide", "soun"], 0x41);
  const init1080 = buildIsoBmffInitSegment(["vide", "soun"], 0x62);
  const unindexedSeg = concatBytes(buildMp4Atom("moof", new Uint8Array(32).fill(0x99)), buildMp4Atom("mdat", new Uint8Array(32).fill(0x88)));

  const makeMockResponse = (url, bytes) => ({
    ok: true,
    url,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "video/mp4" : null) },
    clone: () => makeMockResponse(url, bytes),
    arrayBuffer: async () => bytes.slice().buffer,
  });

  const mainContext = {
    location: { href: "https://www.instagram.com/reels/" },
    URL: Object.assign(URL, { createObjectURL: () => "blob:https://www.instagram.com/loop-abr-blob" }),
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    CustomEvent: MockCustomEvent,
    TextDecoder,
    queueMicrotask,
    atob,
    document: harness.document,
    Uint8Array,
    ArrayBuffer,
    fetch: async (url) => makeMockResponse(url, url === url540 ? init540 : init1080),
  };
  new Script(bridgeSource, { filename: "instagram-mse-bridge.js" }).runInContext(createContext(mainContext));

  const ms = new mainContext.MediaSource();
  const blobUrl = mainContext.URL.createObjectURL(ms);
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.64001f, mp4a.40.2"');
  const video = new harness.MockVideo({ paused: false });
  video.currentSrc = blobUrl;
  video.src = blobUrl;
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  // Initial 540p playback attaches cleanly.
  await mainContext.fetch(url540);
  await Promise.resolve();
  sb.appendBuffer(init540.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: url540,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  const host = harness.hosts[0];
  const startBtn = host._shadow.querySelector(".start");
  assert.equal(startBtn.disabled, false);

  // Reel loops: SourceBuffer.remove(0, 5) resets mapping -> immediately disabled until reverified.
  sb.remove(0, 5);
  assert.equal(startBtn.disabled, true);
  assert.match(host._shadow.querySelector(".status").textContent, /Video stream reset/i);

  // Unindexed segment append MUST stay fail-closed (never guess stale url540).
  sb.appendBuffer(unindexedSeg);
  assert.equal(startBtn.disabled, true);

  // Same Reel re-appends verified 540p segment on loop -> recovers cleanly and clears reset message!
  sb.appendBuffer(init540.slice());
  assert.equal(startBtn.disabled, false);
  assert.doesNotMatch(host._shadow.querySelector(".status").textContent, /Video stream reset/i);

  // ABR switch on the same Reel (540p -> 1080p, same xpv_asset_id) after abort() -> updates to url1080!
  sb.abort();
  assert.equal(startBtn.disabled, true);
  await mainContext.fetch(url1080);
  await Promise.resolve();
  sb.appendBuffer(init1080.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: url1080,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(startBtn.disabled, false);
  assert.equal(host._shadow.querySelector(".quality").value, url1080);
});

test("passive progressive video_versions discovery resolves exact Reel assets, recovers delayed overlays, and never falls back across Reels", async () => {
  const bridgeSource = await readFile(new URL("../instagram-mse-bridge.js", import.meta.url), "utf8");
  const harness = await createContentScriptHarness();

  class MockSourceBuffer {
    appendBuffer() {}
  }
  class MockMediaSource {
    addSourceBuffer() {
      return new MockSourceBuffer();
    }
  }
  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const makeDashUrl = (name, assetId) => {
    const efg = Buffer.from(JSON.stringify({
      vencode_tag: "ig-xpvds.clips.c2-C3.dash_vp9-basic-gen2-hfr_1080p",
      xpv_asset_id: assetId,
    })).toString("base64");
    return `https://instagram.fdac5-2.fna.fbcdn.net/o1/v/t2/f2/m367/${name}_dash.mp4?efg=${encodeURIComponent(efg)}&oh=d_${assetId}`;
  };
  const makeProgUrl = (name, assetId) => {
    const efg = Buffer.from(JSON.stringify({
      vencode_tag: "xpv_progressive.instagram.c1.720p_avc1",
      xpv_asset_id: assetId,
    })).toString("base64");
    return `https://scontent.cdninstagram.com/v/t50.2886-16/${name}_prog.mp4?efg=${encodeURIComponent(efg)}&oh=p_${assetId}`;
  };

  // Three Reels: all three play video-only ('vide' hdlr) MSE DASH streams in the browser.
  // Reel A has SSR JSON progressive video_versions; Reel B has NO progressive version;
  // Reel C receives its progressive video_versions via delayed /graphql/query fetch AFTER video-only overlay rendered!
  const dashUrlA = makeDashUrl("reelA", 910001);
  const progUrlA = makeProgUrl("reelA", 910001);
  const dashUrlB = makeDashUrl("reelB", 910002);
  const dashUrlC = makeDashUrl("reelC", 910003);
  const progUrlC = makeProgUrl("reelC", 910003);

  const dashInitA = buildIsoBmffInitSegment(["vide"], 0x19);
  const dashInitB = buildIsoBmffInitSegment(["vide"], 0x29);
  const dashInitC = buildIsoBmffInitSegment(["vide"], 0x39);

  const ssrScriptNode = {
    tagName: "SCRIPT",
    getAttribute: (attr) => (attr === "type" ? "application/json" : null),
    textContent: JSON.stringify({
      require: [[
        "ScheduledServerJS",
        "handle",
        null,
        [{
          xdt_api__v1__clips__home__connection_v2: {
            edges: [{
              node: {
                media: {
                  code: "C8ReelAAA",
                  video_versions: [
                    { width: 720, height: 1280, url: `${progUrlA}&bytestart=0&byteend=999` },
                    { width: 540, height: 960, url: makeProgUrl("reelA_low", 910001) },
                  ],
                },
              },
            }],
          },
        }],
      ]],
    }),
  };

  const origQuerySelectorAll = harness.document.querySelectorAll;
  harness.document.querySelectorAll = (selector) => {
    if (selector === 'script[type="application/json"]') return [ssrScriptNode];
    return origQuerySelectorAll(selector);
  };

  const makeMediaResp = (url, bytes) => ({
    ok: true,
    url,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "video/mp4" : null) },
    clone: () => makeMediaResp(url, bytes),
    arrayBuffer: async () => bytes.slice().buffer,
  });
  const makeJsonResp = (url, obj) => ({
    ok: true,
    url,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "application/json" : null) },
    clone: () => makeJsonResp(url, obj),
    text: async () => `for (;;);${JSON.stringify(obj)}`,
  });

  let blobIdx = 0;
  const mainContext = {
    location: { href: "https://www.instagram.com/reels/" },
    URL: Object.assign(URL, {
      createObjectURL: () => `blob:https://www.instagram.com/reel-prog-${++blobIdx}`,
    }),
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    CustomEvent: MockCustomEvent,
    TextDecoder,
    queueMicrotask,
    atob,
    document: harness.document,
    Uint8Array,
    ArrayBuffer,
    fetch: async (url) => {
      if (url === dashUrlA) return makeMediaResp(url, dashInitA);
      if (url === dashUrlB) return makeMediaResp(url, dashInitB);
      if (url === dashUrlC) return makeMediaResp(url, dashInitC);
      if (String(url).includes("/graphql/query")) {
        return makeJsonResp(url, {
          data: {
            xdt_shortcode_media: {
              code: "C8ReelCCC",
              video_dash_manifest: `<MPD><Period><AdaptationSet><Representation><BaseURL>${dashUrlC.replace(/&/g, "&amp;")}</BaseURL></Representation></AdaptationSet></Period></MPD>`,
              video_versions: [{ width: 720, height: 1280, url: progUrlC }],
            },
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  };
  new Script(bridgeSource, { filename: "instagram-mse-bridge.js" }).runInContext(createContext(mainContext));

  const setupReelPlayer = (shortcode) => {
    const ms = new mainContext.MediaSource();
    const blobUrl = mainContext.URL.createObjectURL(ms);
    const sbVid = ms.addSourceBuffer('video/mp4; codecs="vp09.00.31.08"');
    ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.5"');
    const article = {
      querySelectorAll: (sel) => (sel === "video" ? [vid] : [{
        href: `https://www.instagram.com/reel/${shortcode}/`,
        getAttribute: () => `/reel/${shortcode}/`,
      }]),
      querySelector: () => null,
    };
    const vid = new harness.MockVideo({ paused: false });
    vid.currentSrc = blobUrl;
    vid.src = blobUrl;
    vid.videoWidth = 1080;
    vid.videoHeight = 1920;
    vid.closest = (sel) => (sel === "article" ? article : null);
    harness.videos.push(vid);
    return { ms, blobUrl, sbVid, vid };
  };

  const reelA = setupReelPlayer("C8ReelAAA");
  const reelB = setupReelPlayer("C8ReelBBB");
  const reelC = setupReelPlayer("C8ReelCCC");
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [reelA.vid, reelB.vid, reelC.vid] }]);

  // 1. Reel A appends video-only DASH -> SSR video_versions resolves exact progUrlA (720x1280, bytestart stripped)!
  await mainContext.fetch(dashUrlA);
  await Promise.resolve();
  reelA.sbVid.appendBuffer(dashInitA.slice());
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: progUrlA,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });

  // 2. Reel B appends video-only DASH -> NO video_versions for 910002 -> MUST fail closed (never borrow Reel A or C)!
  await mainContext.fetch(dashUrlB);
  await Promise.resolve();
  reelB.sbVid.appendBuffer(dashInitB.slice());

  // 3. Reel C appends video-only DASH BEFORE its GraphQL JSON arrives -> starts as video-only unavailable...
  await mainContext.fetch(dashUrlC);
  await Promise.resolve();
  reelC.sbVid.appendBuffer(dashInitC.slice());
  assert.equal(harness.hosts.length, 3);
  const [hostA, hostB, hostC] = harness.hosts;
  assert.equal(hostA._shadow.querySelector(".start").disabled, false);
  assert.equal(hostA._shadow.querySelector(".quality").value, progUrlA);
  assert.match(hostA._shadow.querySelector(".quality").children[0].textContent, /1280p \(720 × 1280\)/);
  assert.equal(hostB._shadow.querySelector(".start").disabled, true);
  assert.match(hostB._shadow.querySelector(".status").textContent, /video-only DASH stream without audio/i);
  assert.equal(hostC._shadow.querySelector(".start").disabled, true);

  // ...Now Reel C's /graphql/query JSON response arrives -> hostC recovers from video-only to verified progUrlC!
  await mainContext.fetch("https://www.instagram.com/graphql/query");
  await Promise.resolve();
  await Promise.resolve();
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: progUrlC,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(hostC._shadow.querySelector(".start").disabled, false);
  assert.equal(hostC._shadow.querySelector(".quality").value, progUrlC);
  assert.doesNotMatch(hostC._shadow.querySelector(".status").textContent, /video-only DASH/i);
  // Reel B STILL remains fail-closed!
  assert.equal(hostB._shadow.querySelector(".start").disabled, true);

  // Clicking Download on Reel A and Reel C dispatches each Reel's exact progressive URL and shortcode.
  await hostA._shadow.querySelector(".start").listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  await hostC._shadow.querySelector(".start").listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  const handoffs = harness.sentMessages.filter((m) => m.type === "fluxnet:video-download");
  assert.equal(handoffs.length, 2);
  assert.equal(handoffs[0].url, progUrlA);
  assert.equal(handoffs[0].shortcode, "C8ReelAAA");
  assert.equal(handoffs[1].url, progUrlC);
  assert.equal(handoffs[1].shortcode, "C8ReelCCC");
});

test("sameMediaResourceUrl preserves xpv_asset_id identity and rejects distinct assets sharing a generic CDN path", async () => {
  const harness = await createContentScriptHarness();
  const videoA = new harness.MockVideo({ paused: false });
  videoA.currentSrc = "blob:https://www.instagram.com/asset-id-check-a";
  videoA.src = videoA.currentSrc;
  harness.videos.push(videoA);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [videoA] }]);

  const efgAsset1 = Buffer.from(JSON.stringify({ vencode_tag: "xpv_progressive.720p", xpv_asset_id: 1110001 })).toString("base64");
  const efgAsset2 = Buffer.from(JSON.stringify({ vencode_tag: "xpv_progressive.720p", xpv_asset_id: 2220002 })).toString("base64");
  // Identical CDN origin + pathname, differing ONLY in efg.xpv_asset_id!
  const sharedPathAsset1 = `https://scontent.cdninstagram.com/v/t50.2886-16/shared_endpoint.mp4?efg=${encodeURIComponent(efgAsset1)}&oh=sig1`;
  const sharedPathAsset2 = `https://scontent.cdninstagram.com/v/t50.2886-16/shared_endpoint.mp4?efg=${encodeURIComponent(efgAsset2)}&oh=sig2`;

  harness.document.dispatchEvent({
    type: "fluxnet:mse-video-source",
    detail: { blobUrl: videoA.currentSrc, mediaUrl: sharedPathAsset1, generation: 1, trackKind: "muxed" },
  });
  // Confirming asset 2 at the same pathname MUST NOT bind to videoA (which is mapped to asset 1)!
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: sharedPathAsset2,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 0);

  // Confirming asset 1 (even with rotated oh signature) binds cleanly!
  const rotatedSigAsset1 = `https://scontent.cdninstagram.com/v/t50.2886-16/shared_endpoint.mp4?efg=${encodeURIComponent(efgAsset1)}&oh=sig1_rotated`;
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: rotatedSigAsset1,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });
  assert.equal(harness.hosts.length, 1);
  assert.equal(harness.hosts[0]._shadow.querySelector(".quality").value, rotatedSigAsset1);
});

test("video-only resources stay non-downloadable across detectedResources, deduplicateResources, and validation", () => {
  const explicitVideoOnlyEfg = Buffer.from(JSON.stringify({
    vencode_tag: "ig_dash_vp9_video_only_1080p",
    is_video_only: true,
    xpv_asset_id: 444555666,
  })).toString("base64");
  const explicitVideoOnlyUrl = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/explicit_vo.mp4?efg=${encodeURIComponent(explicitVideoOnlyEfg)}&oh=vo1`;

  const runtimeDashEfg = Buffer.from(JSON.stringify({
    vencode_tag: "ig-xpvds.clips.c2-C3.dash_vp9-basic-gen2-hfr_1080p",
    xpv_asset_id: 444555777,
  })).toString("base64");
  const runtimeDashVideoOnlyUrl = `https://instagram.fdac5-1.fna.fbcdn.net/o1/v/t2/f2/m367/runtime_vo.mp4?efg=${encodeURIComponent(runtimeDashEfg)}&oh=vo2`;

  const progMuxedEfg = Buffer.from(JSON.stringify({
    vencode_tag: "xpv_progressive.instagram.720p_avc1",
    xpv_asset_id: 444555777,
  })).toString("base64");
  const progMuxedUrl = `https://scontent.cdninstagram.com/v/t50.2886-16/runtime_prog.mp4?efg=${encodeURIComponent(progMuxedEfg)}&oh=pm1`;

  // 1. Explicit video-only URL is never classified as downloadable MP4.
  assert.equal(isInstagramVideoOnlyUrl(explicitVideoOnlyUrl), true);
  assert.equal(classifyMediaUrl(explicitVideoOnlyUrl, "video/mp4", false), null);
  assert.deepEqual(classifyMediaUrl(explicitVideoOnlyUrl, "video/mp4", true), {
    url: explicitVideoOnlyUrl,
    mediaType: "unsupported-video",
    downloadable: false,
    videoOnly: true,
  });

  // 2. Storage/popup deduplicateResources preserves videoOnly: true & downloadable: false even if merged with an earlier webRequest entry!
  const deduped = deduplicateResources([
    {
      url: runtimeDashVideoOnlyUrl,
      mediaType: "unsupported-video",
      mimeType: "video/mp4",
      pageTitle: "Instagram Reel",
      pageDomain: "www.instagram.com",
      downloadable: false,
      videoOnly: true,
    },
    {
      url: runtimeDashVideoOnlyUrl,
      mediaType: "mp4",
      mimeType: "video/mp4",
      pageTitle: "Instagram Reel",
      pageDomain: "www.instagram.com",
      downloadable: true,
    },
    {
      url: progMuxedUrl,
      mediaType: "mp4",
      mimeType: "video/mp4",
      pageTitle: "Instagram Reel",
      pageDomain: "www.instagram.com",
      downloadable: true,
    },
  ]);

  const voEntry = deduped.find((r) => r.url === runtimeDashVideoOnlyUrl);
  const muxedEntry = deduped.find((r) => r.url === progMuxedUrl);
  assert.ok(voEntry);
  assert.equal(voEntry.downloadable, false);
  assert.equal(voEntry.videoOnly, true);
  assert.equal(voEntry.mediaType, "unsupported-video");
  assert.ok(muxedEntry);
  assert.equal(muxedEntry.downloadable, true);
  assert.equal(muxedEntry.mediaType, "mp4");

  // 3. Message validators reject video-only resources for download/sendMedia and accept them only as unsupported reports.
  assert.equal(validateMediaMessage({ ...voEntry, mediaType: "mp4", downloadable: true }), false);
  assert.equal(validateMediaMessage({
    url: explicitVideoOnlyUrl,
    mediaType: "mp4",
    downloadable: true,
    pageTitle: "Reel",
    pageDomain: "www.instagram.com",
  }), false);
  assert.equal(validateDownloadMessage({
    url: runtimeDashVideoOnlyUrl,
    mediaType: "mp4",
    videoOnly: true,
    pageTitle: "Reel",
    pageDomain: "www.instagram.com",
    mimeType: "video/mp4",
    totalBytes: null,
  }), false);
  assert.equal(validateUnsupportedMessage(voEntry), true);
  assert.equal(validateMediaMessage(muxedEntry), true);
});

let backgroundHarnessSeq = 0;

async function createBackgroundScriptHarness(initialLocal = {}) {
  const localStore = {
    detectedResources: [],
    settings: {},
    ...structuredClone(initialLocal),
  };
  const sessionStore = {};
  const runtimeMessageListeners = [];
  const headersReceivedListeners = [];
  const nativeMessages = [];
  const badgeUpdates = [];
  const tabMessages = [];

  const yieldMacrotask = () => new Promise((resolve) => setImmediate(resolve));

  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          await yieldMacrotask();
          if (typeof key === "string") {
            return key in localStore ? { [key]: structuredClone(localStore[key]) } : {};
          }
          return structuredClone(localStore);
        },
        async set(patch) {
          await yieldMacrotask();
          for (const [k, v] of Object.entries(patch)) {
            localStore[k] = structuredClone(v);
          }
        },
      },
      session: {
        async get(key) {
          await yieldMacrotask();
          if (typeof key === "string") {
            return key in sessionStore ? { [key]: structuredClone(sessionStore[key]) } : {};
          }
          return structuredClone(sessionStore);
        },
        async set(patch) {
          await yieldMacrotask();
          Object.assign(sessionStore, structuredClone(patch));
        },
      },
      onChanged: { addListener() {} },
    },
    runtime: {
      lastError: null,
      onMessage: { addListener: (fn) => runtimeMessageListeners.push(fn) },
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      sendMessage: async () => ({ ok: true }),
      sendNativeMessage(_host, message, callback) {
        if (message?.action !== "ping") {
          nativeMessages.push(structuredClone(message));
        }
        setImmediate(() => callback({ ok: true }));
      },
      getURL: (path) => `chrome-extension://clgiddogjgpjllmjgpffopnmighkmhae/${path}`,
    },
    alarms: {
      onAlarm: { addListener() {} },
      clear: async () => true,
      create: async () => {},
    },
    action: {
      setBadgeBackgroundColor: async () => {},
      setBadgeText: async ({ text }) => {
        badgeUpdates.push(text);
      },
    },
    tabs: {
      get: async (tabId) => ({ id: tabId, url: "https://www.instagram.com/reels/", title: "Instagram Reels", status: "complete" }),
      query: async () => [],
      sendMessage: async (tabId, message) => {
        tabMessages.push({ tabId, message });
        return { ok: true };
      },
      onActivated: { addListener() {} },
      onUpdated: { addListener() {} },
      onRemoved: { addListener() {} },
      onReplaced: { addListener() {} },
    },
    webRequest: {
      onBeforeRequest: { addListener() {} },
      onHeadersReceived: { addListener: (fn) => headersReceivedListeners.push(fn) },
    },
    downloads: {
      onCreated: { addListener() {} },
    },
    windows: {
      create: async () => ({ id: 1 }),
      onRemoved: { addListener() {} },
    },
  };

  const bg = await import(`../background.js?phase_a2=${++backgroundHarnessSeq}`);

  function dispatchRuntimeMessage(message, sender) {
    return new Promise((resolve) => {
      let handledAsync = false;
      for (const listener of runtimeMessageListeners) {
        const res = listener(message, sender, (reply) => resolve(reply));
        if (res === true) handledAsync = true;
      }
      if (!handledAsync) setImmediate(() => resolve(undefined));
    });
  }

  return {
    bg,
    localStore,
    nativeMessages,
    badgeUpdates,
    tabMessages,
    headersReceivedListeners,
    dispatchRuntimeMessage,
  };
}

function makeInstagramProgressiveUrl({
  host = "instagram.fdac5-1.fna.fbcdn.net",
  path = "/v/t50.2886-16/reel_muxed.mp4",
  assetId = 900100200,
  vencodeTag = "xpv_progressive.instagram.720p_avc1",
  sig = "sig_v1",
  oe = "6AF99901",
} = {}) {
  const efgObj = { vencode_tag: vencodeTag };
  if (assetId !== null && assetId !== undefined) {
    efgObj.xpv_asset_id = assetId;
  }
  const efg = Buffer.from(JSON.stringify(efgObj)).toString("base64");
  return `https://${host}${path}?efg=${encodeURIComponent(efg)}&_nc_ht=${host}&oh=${sig}&oe=${oe}`;
}

test("Phase A.2 (1): concurrent rememberResource calls serialize through updateDetectedResources without losing entries or poisoning queue on error", async () => {
  const { bg, localStore } = await createBackgroundScriptHarness();

  const resources = [1, 2, 3, 4, 5].map((i) => ({
    url: makeInstagramProgressiveUrl({ path: `/v/t50.2886-16/concurrent_${i}.mp4`, assetId: 800000 + i, sig: `s${i}` }),
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
    pageTitle: `Reel ${i}`,
    pageDomain: "www.instagram.com",
    pageUrl: `https://www.instagram.com/reel/CONC${i}/`,
    tabId: 11,
    width: 720,
    height: 1280,
  }));

  // Inject an intentional updater failure mid-queue to ensure queue is never poisoned.
  const failingOp = bg.updateDetectedResources(() => {
    throw new Error("Simulated updater failure");
  });
  const results = await Promise.all([
    bg.rememberResource(resources[0]),
    bg.rememberResource(resources[1]),
    failingOp.catch((err) => err.message),
    bg.rememberResource(resources[2]),
    bg.rememberResource(resources[3]),
    bg.rememberResource(resources[4]),
  ]);

  assert.equal(results[2], "Simulated updater failure");
  assert.deepEqual([results[0], results[1], results[3], results[4], results[5]], [true, true, true, true, true]);
  assert.equal(localStore.detectedResources.length, 5);
  for (const expected of resources) {
    assert.ok(
      localStore.detectedResources.some((stored) => stored.url === expected.url && stored.downloadable === true),
      `Expected ${expected.url} to survive concurrent rememberResource writes`,
    );
  }
});

test("Phase A.2 (2): concurrent rememberResource and markTabResourceVideoOnly preserve both updates", async () => {
  const dashUrl = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-2.fna.fbcdn.net",
    path: "/o1/v/t2/f2/m367/dash_track.mp4",
    assetId: 710001,
    vencodeTag: "ig-xpvds.clips.dash_vp9_1080p",
    sig: "dash_sig",
  });
  const muxedUrl = makeInstagramProgressiveUrl({
    host: "scontent.cdninstagram.com",
    path: "/v/t50.2886-16/muxed_reel.mp4",
    assetId: 710002,
    sig: "muxed_sig",
  });

  const { bg, localStore } = await createBackgroundScriptHarness({
    detectedResources: [{
      url: dashUrl,
      mediaType: "mp4",
      mimeType: "video/mp4",
      downloadable: true,
      pageTitle: "Dash Reel",
      pageDomain: "www.instagram.com",
      pageUrl: "https://www.instagram.com/reels/",
      tabId: 15,
    }],
  });

  await Promise.all([
    bg.markTabResourceVideoOnly(15, dashUrl),
    bg.rememberResource({
      url: muxedUrl,
      mediaType: "mp4",
      mimeType: "video/mp4",
      downloadable: true,
      pageTitle: "Muxed Reel",
      pageDomain: "www.instagram.com",
      pageUrl: "https://www.instagram.com/reels/",
      tabId: 15,
      width: 720,
      height: 1280,
    }),
  ]);

  const storedDash = localStore.detectedResources.find((item) => item.url === dashUrl);
  const storedMuxed = localStore.detectedResources.find((item) => item.url === muxedUrl);
  assert.ok(storedDash);
  assert.equal(storedDash.videoOnly, true);
  assert.equal(storedDash.downloadable, false);
  assert.ok(storedMuxed);
  assert.equal(storedMuxed.downloadable, true);
  assert.notEqual(storedMuxed.videoOnly, true);
});

test("Phase A.2 (3): partial-media cleanup in onHeadersReceived cannot clobber a concurrent rememberResource registration", async () => {
  const brokenUrl = "https://scontent.cdninstagram.com/v/t51/broken_partial.mp4?signature=bad";
  const validMuxedUrl = makeInstagramProgressiveUrl({
    path: "/v/t50.2886-16/fresh_valid_reel.mp4",
    assetId: 720099,
    sig: "good_sig",
  });

  const { bg, localStore, headersReceivedListeners } = await createBackgroundScriptHarness({
    detectedResources: [{
      url: brokenUrl,
      mediaType: "mp4",
      mimeType: "video/mp4",
      downloadable: true,
      pageTitle: "Broken Partial",
      pageDomain: "www.instagram.com",
      tabId: 22,
    }],
  });

  // Trigger onHeadersReceived 206 without Content-Range (unrecoverable partial media) concurrently with rememberResource.
  headersReceivedListeners[0]({
    tabId: 22,
    url: brokenUrl,
    statusCode: 206,
    responseHeaders: [{ name: "Content-Type", value: "video/mp4" }],
  });
  await bg.rememberResource({
    url: validMuxedUrl,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
    pageTitle: "Valid Reel",
    pageDomain: "www.instagram.com",
    pageUrl: "https://www.instagram.com/reel/VALID22/",
    tabId: 22,
    width: 1080,
    height: 1920,
  });
  // Flush queued storage operations.
  await bg.updateDetectedResources((items) => ({ changed: false, resources: items }));

  assert.equal(localStore.detectedResources.some((item) => item.url === brokenUrl), false);
  assert.equal(localStore.detectedResources.some((item) => item.url === validMuxedUrl && item.downloadable === true), true);
});

test("Phase A.2 (4 & 5): exact URL match works and rotated signed URL matches same canonical asset identity using freshest registered URL", async () => {
  const initialSignedUrl = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-1.fna.fbcdn.net",
    path: "/v/t50.2886-16/10000000_reel1.mp4",
    assetId: 555666777,
    sig: "00_initial_stale_sig",
    oe: "6AF10001",
  });
  const refreshedSignedUrl = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-1.fna.fbcdn.net",
    path: "/v/t50.2886-16/10000000_reel1.mp4",
    assetId: 555666777,
    sig: "00_refreshed_fresh_sig",
    oe: "6AF99999",
  });
  const exactUrl = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-1.fna.fbcdn.net",
    path: "/v/t50.2886-16/20000000_reel2.mp4",
    assetId: 888999000,
    sig: "00_exact_sig",
  });

  const { dispatchRuntimeMessage, nativeMessages } = await createBackgroundScriptHarness({
    detectedResources: [
      {
        url: refreshedSignedUrl,
        mediaType: "mp4",
        mimeType: "video/mp4",
        downloadable: true,
        pageTitle: "Instagram Reel 1",
        pageDomain: "www.instagram.com",
        pageUrl: "https://www.instagram.com/reel/C8RotReel1/",
        tabId: 31,
        width: 718,
        height: 1276,
      },
      {
        url: exactUrl,
        mediaType: "mp4",
        mimeType: "video/mp4",
        downloadable: true,
        pageTitle: "Instagram Reel 2",
        pageDomain: "www.instagram.com",
        pageUrl: "https://www.instagram.com/reel/C8ExactReel2/",
        tabId: 31,
        width: 720,
        height: 720,
      },
    ],
  });

  // Test 4: Exact URL match
  const exactReply = await dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "handoff-exact-1",
    videoId: "vid-exact",
    sourceId: `mp4:${exactUrl}`,
    url: exactUrl,
    format: "mp4",
    width: 720,
    height: 720,
    pageTitle: "Instagram Reel 2",
    pageUrl: "https://www.instagram.com/reel/C8ExactReel2/",
    shortcode: "C8ExactReel2",
  }, { tab: { id: 31, url: "https://www.instagram.com/reel/C8ExactReel2/" } });

  assert.equal(exactReply?.ok, true);
  assert.equal(exactReply?.url, exactUrl);
  assert.equal(nativeMessages.at(-1)?.resource?.url, exactUrl);

  // Test 5: Rotated signed URL matches canonical identity + xpv_asset_id and dispatches freshest registered URL!
  const rotatedReply = await dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "handoff-rotated-1",
    videoId: "vid-rot-1",
    sourceId: `mp4:${initialSignedUrl}`,
    url: initialSignedUrl,
    format: "mp4",
    width: 718,
    height: 1276,
    pageTitle: "Instagram Reel 1",
    pageUrl: "https://www.instagram.com/reel/C8RotReel1/",
    shortcode: "C8RotReel1",
  }, { tab: { id: 31, url: "https://www.instagram.com/reel/C8RotReel1/" } });

  assert.equal(rotatedReply?.ok, true);
  assert.equal(rotatedReply?.url, refreshedSignedUrl);
  assert.equal(rotatedReply?.sourceId, `mp4:${refreshedSignedUrl}`);
  assert.equal(nativeMessages.at(-1)?.resource?.url, refreshedSignedUrl);
  assert.equal(nativeMessages.at(-1)?.resource?.sourceId, `mp4:${refreshedSignedUrl}`);
});

test("Phase A.2 (6, 7, 8, 9, 10): signed URL fallback fails closed on mismatched asset ID, Reel path/origin, tabId, video-only, missing asset ID, or ambiguity", async () => {
  const registeredReelA = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-1.fna.fbcdn.net",
    path: "/v/t50.2886-16/shared_or_reel_a.mp4",
    assetId: 111222333,
    sig: "sig_registered",
  });
  const differentAssetSamePath = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-1.fna.fbcdn.net",
    path: "/v/t50.2886-16/shared_or_reel_a.mp4",
    assetId: 999888777,
    sig: "sig_other_asset",
  });
  const differentReelPathSameAsset = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-1.fna.fbcdn.net",
    path: "/v/t50.2886-16/completely_different_reel.mp4",
    assetId: 111222333,
    sig: "sig_other_path",
  });
  const differentOriginSameAsset = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-2.fna.fbcdn.net",
    path: "/v/t50.2886-16/shared_or_reel_a.mp4",
    assetId: 111222333,
    sig: "sig_other_origin",
  });
  const videoOnlyStoredUrl = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-1.fna.fbcdn.net",
    path: "/o1/v/t2/f2/m367/video_only_reel.mp4",
    assetId: 444555666,
    vencodeTag: "ig-xpvds.clips.dash_vp9_1080p",
    sig: "sig_vo_stored",
  });
  const videoOnlyRotatedRequest = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-1.fna.fbcdn.net",
    path: "/o1/v/t2/f2/m367/video_only_reel.mp4",
    assetId: 444555666,
    vencodeTag: "ig-xpvds.clips.dash_vp9_1080p",
    sig: "sig_vo_stale",
  });
  const noAssetStoredUrl = makeInstagramProgressiveUrl({
    host: "scontent.cdninstagram.com",
    path: "/v/t50.2886-16/no_asset.mp4",
    assetId: null,
    sig: "sig_no_asset_fresh",
  });
  const noAssetRotatedRequest = makeInstagramProgressiveUrl({
    host: "scontent.cdninstagram.com",
    path: "/v/t50.2886-16/no_asset.mp4",
    assetId: null,
    sig: "sig_no_asset_stale",
  });

  const { bg, dispatchRuntimeMessage, nativeMessages } = await createBackgroundScriptHarness({
    detectedResources: [
      {
        url: registeredReelA,
        mediaType: "mp4",
        mimeType: "video/mp4",
        downloadable: true,
        pageTitle: "Reel A",
        pageDomain: "www.instagram.com",
        pageUrl: "https://www.instagram.com/reel/REELA/",
        tabId: 40,
      },
      {
        url: videoOnlyStoredUrl,
        mediaType: "unsupported-video",
        mimeType: "video/mp4",
        downloadable: false,
        videoOnly: true,
        pageTitle: "Video Only Reel",
        pageDomain: "www.instagram.com",
        pageUrl: "https://www.instagram.com/reel/VO/",
        tabId: 40,
      },
      {
        url: noAssetStoredUrl,
        mediaType: "mp4",
        mimeType: "video/mp4",
        downloadable: true,
        pageTitle: "No Asset Reel",
        pageDomain: "www.instagram.com",
        pageUrl: "https://www.instagram.com/reel/NOASSET/",
        tabId: 40,
      },
    ],
  });

  // Test 6: Different xpv_asset_id on same CDN path NEVER matches
  const diffAssetReply = await dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "h-diff-asset",
    url: differentAssetSamePath,
    sourceId: `mp4:${differentAssetSamePath}`,
    format: "mp4",
  }, { tab: { id: 40, url: "https://www.instagram.com/reels/" } });
  assert.equal(diffAssetReply?.ok, false);
  assert.match(diffAssetReply?.error || "", /no longer available/i);

  // Test 7: Different Reel pathname or CDN origin NEVER matches
  for (const wrongReelUrl of [differentReelPathSameAsset, differentOriginSameAsset]) {
    const reply = await dispatchRuntimeMessage({
      type: "fluxnet:video-download",
      handoffId: `h-wrong-${Math.random()}`,
      url: wrongReelUrl,
      sourceId: `mp4:${wrongReelUrl}`,
      format: "mp4",
    }, { tab: { id: 40, url: "https://www.instagram.com/reels/" } });
    assert.equal(reply?.ok, false);
    assert.match(reply?.error || "", /no longer available/i);
  }

  // Test 8: Different tabId NEVER matches
  const rotatedSameReelA = makeInstagramProgressiveUrl({
    host: "instagram.fdac5-1.fna.fbcdn.net",
    path: "/v/t50.2886-16/shared_or_reel_a.mp4",
    assetId: 111222333,
    sig: "sig_stale_tab_check",
  });
  const wrongTabReply = await dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "h-wrong-tab",
    url: rotatedSameReelA,
    sourceId: `mp4:${rotatedSameReelA}`,
    format: "mp4",
  }, { tab: { id: 99, url: "https://www.instagram.com/reels/" } });
  assert.equal(wrongTabReply?.ok, false);
  assert.match(wrongTabReply?.error || "", /no longer available/i);

  // Test 9: Video-only resources NEVER become downloadable through fallback matching
  const voReply = await dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "h-video-only",
    url: videoOnlyRotatedRequest,
    sourceId: `mp4:${videoOnlyRotatedRequest}`,
    format: "mp4",
  }, { tab: { id: 40, url: "https://www.instagram.com/reels/" } });
  assert.equal(voReply?.ok, false);
  assert.match(voReply?.error || "", /video-only DASH track without audio/i);

  // Test 10a: Missing xpv_asset_id NEVER falls back to pathname-only matching
  const noAssetReply = await dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "h-no-asset",
    url: noAssetRotatedRequest,
    sourceId: `mp4:${noAssetRotatedRequest}`,
    format: "mp4",
  }, { tab: { id: 40, url: "https://www.instagram.com/reels/" } });
  assert.equal(noAssetReply?.ok, false);
  assert.match(noAssetReply?.error || "", /no longer available/i);

  // Test 10b: Ambiguous canonical matches (2 distinct stored candidates for same canonical identity) fail closed
  const ambig1 = makeInstagramProgressiveUrl({ path: "/v/t50.2886-16/ambig.mp4", assetId: 303030, sig: "ambig_a" });
  const ambig2 = makeInstagramProgressiveUrl({ path: "/v/t50.2886-16/ambig.mp4", assetId: 303030, sig: "ambig_b" });
  const ambigReq = makeInstagramProgressiveUrl({ path: "/v/t50.2886-16/ambig.mp4", assetId: 303030, sig: "ambig_req" });
  const ambigLookup = bg.resolveRegisteredTabVideoResource([
    { url: ambig1, mediaType: "mp4", downloadable: true, tabId: 40 },
    { url: ambig2, mediaType: "mp4", downloadable: true, tabId: 40 },
  ], { url: ambigReq, format: "mp4" }, 40, new Set());
  assert.equal(ambigLookup.resource, null);
  assert.equal(ambigLookup.ambiguous, true);

  assert.equal(nativeMessages.length, 0);
});

test("Phase A.2 (11 & 12): content.js recovers registration on 'no longer available' rejection without auto-retrying, while preserving registration on other errors", async () => {
  const reelUrl = makeInstagramProgressiveUrl({
    path: "/v/t50.2886-16/recoverable_reel.mp4",
    assetId: 60607070,
    sig: "sig_rec",
  });
  let downloadResponseQueue = [
    { ok: false, error: "The selected video format is no longer available." },
    { ok: false, error: "Specified native messaging host not found." },
    { ok: true, handoffId: "ok-after-recovery" },
  ];

  const harness = await createContentScriptHarness([], {
    onSendMessage(message) {
      if (message?.type === "fluxnet:video-download") {
        return downloadResponseQueue.shift() || { ok: true };
      }
      return { ok: true };
    },
  });

  const article = {
    querySelectorAll: () => [{
      href: "https://www.instagram.com/creator/reel/C8RecovReel/",
      getAttribute: () => "/creator/reel/C8RecovReel/",
    }],
    querySelector: () => null,
  };
  const video = new harness.MockVideo({ paused: false });
  video.currentSrc = "blob:https://www.instagram.com/recover-blob-1";
  video.src = video.currentSrc;
  video.closest = (selector) => (selector === "article" ? article : null);
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  harness.document.dispatchEvent({
    type: "fluxnet:mse-video-source",
    detail: { blobUrl: video.currentSrc, mediaUrl: reelUrl, generation: 1, trackKind: "muxed" },
  });
  await Promise.resolve();
  await Promise.resolve();
  harness.runtimeListeners[0]({
    type: "fluxnet:resource-confirmed",
    url: reelUrl,
    mediaType: "mp4",
    mimeType: "video/mp4",
    downloadable: true,
  });

  assert.equal(harness.hosts.length, 1);
  const host = harness.hosts[0];
  const toggleBtn = host._shadow.querySelector(".toggle");
  const startBtn = host._shadow.querySelector(".start");
  const statusEl = host._shadow.querySelector(".status");

  const mediaRegistrationsInitial = harness.sentMessages.filter((m) => m.type === "fluxnet:media").length;
  assert.equal(mediaRegistrationsInitial, 1);
  assert.equal(startBtn.disabled, false);

  // Test 11: First click fails with "The selected video format is no longer available."
  await startBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  assert.match(statusEl.textContent, /selected video format is no longer available/i);
  // Registration was reset, so startBtn is disabled until re-registered, and NO automatic download retry happened!
  assert.equal(startBtn.disabled, true);
  assert.equal(harness.sentMessages.filter((m) => m.type === "fluxnet:video-download").length, 1);

  // Closing and reopening the overlay panel runs retrySelectedSourceRegistration -> re-sends fluxnet:media for reelUrl!
  toggleBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} }); // closes open panel
  toggleBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} }); // reopens panel -> triggers re-registration
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.sentMessages.filter((m) => m.type === "fluxnet:media").length, 2);
  assert.equal(startBtn.disabled, false);

  // Test 12: Second click fails with Native Messaging error -> registration MUST remain intact (startBtn stays enabled, no extra fluxnet:media on toggle)!
  await startBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  assert.match(statusEl.textContent, /Specified native messaging host not found/i);
  assert.equal(startBtn.disabled, false);
  toggleBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} }); // closes panel
  toggleBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} }); // reopens panel
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.sentMessages.filter((m) => m.type === "fluxnet:media").length, 2);

  // Third click succeeds with preserved Reel identity and shortcode!
  await startBtn.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
  const finalDownload = harness.sentMessages.filter((m) => m.type === "fluxnet:video-download").at(-1);
  assert.equal(finalDownload.url, reelUrl);
  assert.equal(finalDownload.shortcode, "C8RecovReel");
  assert.match(statusEl.textContent, /Handoff sent to FluxNet/i);
});

test("Instagram video-only DASH routes page URL via website-video with video-only fallback and never shows empty dropdowns", async () => {
  const bg = await createBackgroundScriptHarness();
  const pageUrl = "https://www.instagram.com/reel/C8SplitReel99/";
  const videoOnlyUrl = "https://scontent.cdninstagram.com/v/t66.30100-16/split_video.mp4?efg=eyJ2ZW5jb2RlX3RhZyI6ImRhc2hfdmlkZW9fb25seV8xMDgwcCIsImlzX3ZpZGVvX29ubHkiOnRydWV9";

  // 1. Website-video handoff with fallbackUrl must pass validation and send page URL to FluxNet (yt-dlp + FFmpeg merge)
  const websiteRes = await bg.dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "handoff-ig-split-1",
    format: "website-video",
    url: pageUrl,
    fallbackUrl: videoOnlyUrl,
    pageUrl,
    pageTitle: "Instagram Reel",
    shortcode: "C8SplitReel99",
    width: 1080,
    height: 1920,
  }, { tab: { id: 7, url: pageUrl, title: "Instagram Reel" } });
  assert.equal(websiteRes.ok, true);
  const websiteNative = bg.nativeMessages.at(-1);
  assert.equal(websiteNative.action, "sendDownload");
  assert.equal(websiteNative.resource.mediaType, "website-video");
  assert.equal(websiteNative.resource.url, pageUrl);
  assert.equal(websiteNative.resource.fallbackUrl, videoOnlyUrl);

  // 2. Explicit user-selected video-only fallback must also be accepted when no audio is available
  const videoOnlyRes = await bg.dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "handoff-ig-vo-2",
    format: "video-only",
    videoOnly: true,
    url: videoOnlyUrl,
    pageUrl,
    pageTitle: "Instagram Reel",
    shortcode: "C8SplitReel99",
    width: 1080,
    height: 1920,
  }, { tab: { id: 7, url: pageUrl, title: "Instagram Reel" } });
  assert.equal(videoOnlyRes.ok, true);
  const voNative = bg.nativeMessages.at(-1);
  assert.equal(voNative.action, "sendDownload");
  assert.equal(voNative.resource.mediaType, "video-only");
  assert.equal(voNative.resource.url, videoOnlyUrl);

  // 3. Universal website-video handoff works for Facebook / YouTube / Vimeo / any public page
  const fbUrl = "https://www.facebook.com/watch/?v=1234567890";
  const fbRes = await bg.dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "handoff-fb-1",
    format: "website-video",
    url: fbUrl,
    pageUrl: fbUrl,
    pageTitle: "Facebook Watch Video",
  }, { tab: { id: 8, url: fbUrl, title: "Facebook Watch Video" } });
  assert.equal(fbRes.ok, true);
  assert.equal(bg.nativeMessages.at(-1).resource.url, fbUrl);
  assert.equal(bg.nativeMessages.at(-1).resource.mediaType, "website-video");

  // 4. .mov direct media is classified as downloadable
  const mov = classifyMediaUrl("https://cdn.example.com/clip.mov", "video/quicktime");
  assert.equal(mov?.mediaType, "mov");
  assert.equal(mov?.downloadable, true);
});

test("part 15: opt-in browser login exports per-site cookies only when enabled and never when off", async () => {
  const { exportSiteCookiesIfEnabled } = await import("../background.js");
  const requestedUrls = [];
  const fakeCookiesApi = {
    async getAll(details) {
      requestedUrls.push(details);
      return [
        {
          domain: ".facebook.com",
          hostOnly: false,
          path: "/",
          secure: true,
          expirationDate: 1900000000.5,
          name: "c_user",
          value: "1000012345",
        },
        {
          domain: ".facebook.com",
          hostOnly: false,
          path: "/",
          secure: true,
          expirationDate: 1900000000,
          name: "xs",
          value: "secret-session-token",
        },
      ];
    },
  };

  // Toggle OFF (default): MUST NOT call chrome.cookies.getAll and MUST return null
  const offResult = await exportSiteCookiesIfEnabled(
    "https://www.facebook.com/watch/?v=999",
    false,
    fakeCookiesApi,
  );
  assert.equal(offResult, null);
  assert.equal(requestedUrls.length, 0);

  // Toggle ON: MUST call chrome.cookies.getAll({ url }) scoped ONLY to the clicked site URL
  const onResult = await exportSiteCookiesIfEnabled(
    "https://www.facebook.com/watch/?v=999",
    true,
    fakeCookiesApi,
  );
  assert.equal(requestedUrls.length, 1);
  assert.deepEqual(requestedUrls[0], { url: "https://www.facebook.com/watch/?v=999" });
  assert.equal(onResult.length, 2);
  assert.equal(onResult[0].domain, ".facebook.com");
  assert.equal(onResult[0].includeSubdomains, true);
  assert.equal(onResult[0].expirationDate, 1900000000);
  assert.equal(onResult[0].name, "c_user");
  assert.equal(onResult[1].name, "xs");
});

test("part 18: video overlay button is compact icon-only and strictly contained inside video frame", async () => {
  const { readFileSync } = await import("node:fs");
  const contentSource = readFileSync(new URL("../content.js", import.meta.url), "utf8");
  // 1. No "FluxNet" text label inside the toggle button; icon-only SVG with compact 28x28 sizing
  assert.doesNotMatch(contentSource, /<span>FluxNet<\/span>/);
  assert.match(contentSource, /width:28px;height:28px/);
  assert.match(contentSource, /aria-label="Download with FluxNet"/);
  assert.match(contentSource, /title="Download with FluxNet"/);
  // 2. Host uses absolute positioning inside the video's own container, NEVER fixed to viewport
  assert.doesNotMatch(contentSource, /position:fixed;z-index:2147483646/);
  assert.match(contentSource, /function resolveOverlayContainer\(video\)/);
  assert.match(contentSource, /container\.append\(host\)/);
});

test("part 19: popup has no engine names and offers per-video qualities plus MP3", async () => {
  const { readFileSync } = await import("node:fs");
  const vsSource = readFileSync(new URL("../video-sources.js", import.meta.url), "utf8");
  const contentSource = readFileSync(new URL("../content.js", import.meta.url), "utf8");

  // 1. No engine jargon in video-sources.js labels or content.js user-facing strings
  assert.doesNotMatch(vsSource, /yt-dlp|ffmpeg/i);
  assert.doesNotMatch(contentSource, /manifestStatus:\s*"[^"]*(?:yt-dlp|ffmpeg)/i);

  // 2. Part 52 full ladder: 1080p-144p always present, above-source disabled with hint, plus 5 audio choices
  const { buildQualityChoices, videoSourceLabel } = globalThis.FluxNetVideoSources;
  assert.equal(videoSourceLabel({ mediaType: "website-video", height: 720 }), "720p · Video");
  assert.equal(videoSourceLabel({ mediaType: "website-video", height: null }), "Detected video");

  const q720 = buildQualityChoices(720);
  assert.deepEqual(
    q720.filter((c) => !c.disabled && c.group === "video").map((c) => c.quality),
    ["720", "480", "360", "240", "144"],
  );
  assert.equal(q720[0].disabled, true);
  assert.match(q720[0].label, /Source is 720p/);
  assert.deepEqual(
    q720.filter((c) => c.group === "audio").map((c) => c.quality),
    ["mp3", "mp3-320", "audio-original", "flac", "wav"],
  );

  const q240 = buildQualityChoices(240);
  assert.deepEqual(
    q240.filter((c) => !c.disabled && c.group === "video").map((c) => c.quality),
    ["240", "144"],
  );
  assert.deepEqual(
    q240.filter((c) => c.disabled).map((c) => c.quality),
    ["1080", "720", "480", "360"],
  );

  const q1080 = buildQualityChoices(1080);
  assert.deepEqual(
    q1080.filter((c) => !c.disabled && c.group === "video").map((c) => c.quality),
    ["1080", "720", "480", "360", "240", "144"],
  );
});

test("part 20: video-only filter excludes GIFs/images/segments and suppresses duplicate browser downloads", async () => {
  // 1. classifyMediaUrl rejects GIFs, images, and raw TS/M4S segments (adapted from Video Grabber MIT)
  assert.equal(classifyMediaUrl("https://cdn.example.com/funny.gif", "image/gif"), null);
  assert.equal(classifyMediaUrl("https://cdn.example.com/funny.gifv", "image/gif"), null);
  assert.equal(classifyMediaUrl("https://cdn.example.com/photo.webp", "image/webp"), null);
  assert.equal(classifyMediaUrl("https://cdn.example.com/photo.avif", "image/avif"), null);
  assert.equal(classifyMediaUrl("https://cdn.example.com/seg01.ts", "video/mp2t"), null);
  assert.equal(classifyMediaUrl("https://cdn.example.com/seg01.m4s", "video/iso.segment"), null);
  // Real video formats still pass
  assert.equal(classifyMediaUrl("https://cdn.example.com/clip.mp4", "video/mp4")?.downloadable, true);
  assert.equal(classifyMediaUrl("https://cdn.example.com/clip.webm", "video/webm")?.downloadable, true);

  // 2. Duplicate browser download suppression cancels + erases the matching Chrome download
  const {
    recordFluxnetDownloadUrl,
    isRecentFluxnetDownloadUrl,
    cancelDuplicateBrowserDownload,
  } = await import("../background.js");
  const testUrl = "https://cdn.example.com/direct-video.mp4";
  recordFluxnetDownloadUrl(testUrl, 1000);
  assert.equal(isRecentFluxnetDownloadUrl(testUrl, 2000), true);
  assert.equal(isRecentFluxnetDownloadUrl(testUrl, 20000), false);

  const cancelled = [];
  const erased = [];
  const fakeDownloadsApi = {
    async cancel(id) { cancelled.push(id); },
    async erase(q) { erased.push(q); },
  };
  const ok = await cancelDuplicateBrowserDownload(42, fakeDownloadsApi);
  assert.equal(ok, true);
  assert.deepEqual(cancelled, [42]);
  assert.deepEqual(erased, [{ id: 42 }]);
});

test("part 22: first-click handoff retries once on dropped pipe and requires app ack", async () => {
  const harness = await createBackgroundScriptHarness();
  const { dispatchRuntimeMessage } = harness;

  // Override sendNativeMessage to simulate a dropped pipe on the 1st sendDownload attempt,
  // followed by a confirmed app ack on the automatic retry.
  let sendDownloadAttempts = 0;
  globalThis.chrome.runtime.sendNativeMessage = (_host, message, callback) => {
    if (message?.action === "ping") {
      setImmediate(() => callback({ ok: true, useBrowserLogin: false }));
      return;
    }
    if (message?.action === "sendDownload") {
      sendDownloadAttempts += 1;
      if (sendDownloadAttempts === 1) {
        globalThis.chrome.runtime.lastError = { message: "Native host has exited." };
        setImmediate(() => {
          callback(undefined);
          globalThis.chrome.runtime.lastError = null;
        });
        return;
      }
      setImmediate(() => callback({ ok: true, handoffAck: true }));
      return;
    }
    setImmediate(() => callback({ ok: true }));
  };

  const retryResult = await dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "p22-retry-1",
    url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
    format: "website-video",
    desiredQuality: "240",
    pageTitle: "Me at the zoo",
    pageUrl: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
  }, { tab: { id: 77, url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" } });

  assert.equal(retryResult?.ok, true);
  assert.equal(retryResult?.acked, true);
  assert.equal(sendDownloadAttempts, 2, "must automatically retry once after dropped pipe");

  // Now simulate app failing to acknowledge (handoffAck: false) on both attempts
  let noAckAttempts = 0;
  globalThis.chrome.runtime.sendNativeMessage = (_host, message, callback) => {
    if (message?.action === "ping") {
      setImmediate(() => callback({ ok: true, useBrowserLogin: false }));
      return;
    }
    noAckAttempts += 1;
    setImmediate(() => callback({ ok: true, handoffAck: false }));
  };

  const noAckResult = await dispatchRuntimeMessage({
    type: "fluxnet:video-download",
    handoffId: "p22-noack-1",
    url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
    format: "website-video",
    desiredQuality: "240",
    pageTitle: "Me at the zoo",
    pageUrl: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
  }, { tab: { id: 77, url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" } });

  assert.equal(noAckResult?.ok, false);
  assert.match(String(noAckResult?.error || ""), /FluxNet did not respond/i);
  assert.equal(noAckAttempts, 2);
});

test("part 23: background re-injects open tabs on reload and content script takeover creates zero duplicate overlays", async () => {
  const { isInjectableTabUrl, reinjectContentScriptsIntoOpenTabs } = await import("../background.js");

  // 1. Restricted URLs are skipped; normal http/https pages are injectable
  assert.equal(isInjectableTabUrl("https://www.youtube.com/watch?v=jNQXAC9IVRw"), true);
  assert.equal(isInjectableTabUrl("http://example.com/video"), true);
  assert.equal(isInjectableTabUrl("chrome://extensions"), false);
  assert.equal(isInjectableTabUrl("edge://settings"), false);
  assert.equal(isInjectableTabUrl("chrome-extension://clgiddogjgpjllmjgpffopnmighkmhae/popup.html"), false);
  assert.equal(isInjectableTabUrl("https://chromewebstore.google.com/detail/xyz"), false);
  assert.equal(isInjectableTabUrl("https://chrome.google.com/webstore/category/extensions"), false);

  // 2. reinjectContentScriptsIntoOpenTabs injects eligible tabs and ignores per-tab errors
  const executed = [];
  const fakeChrome = {
    tabs: {
      async query() {
        return [
          { id: 1, url: "chrome://extensions" },
          { id: 2, url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" },
          { id: 3, url: "https://www.facebook.com/reel/123" },
          { id: 4, url: "https://chromewebstore.google.com/detail/abc" },
        ];
      },
    },
    scripting: {
      async executeScript(opts) {
        executed.push(opts);
        if (opts.target.tabId === 3) throw new Error("Tab discarded");
      },
    },
  };
  const injectedCount = await reinjectContentScriptsIntoOpenTabs(fakeChrome);
  assert.equal(injectedCount, 1);
  assert.deepEqual(
    executed.map((e) => ({ tabId: e.target.tabId, files: e.files })),
    [
      { tabId: 2, files: ["video-sources.js", "download-gesture.js", "content.js"] },
      { tabId: 3, files: ["video-sources.js", "download-gesture.js", "content.js"] },
    ],
  );

  // 3. Re-injecting content.js into an already-injected tab takes over cleanly with zero duplicate overlays
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const videoSourcesCode = readFileSync(new URL("../video-sources.js", import.meta.url), "utf8");
  const gestureCode = readFileSync(new URL("../download-gesture.js", import.meta.url), "utf8");
  const contentCode = readFileSync(new URL("../content.js", import.meta.url), "utf8");

  class FakeElement {
    constructor(tagName = "div") {
      this.tagName = tagName.toUpperCase();
      this.dataset = {};
      this.style = { setProperty() {}, removeProperty() {} };
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this._listeners = new Map();
    }
    appendChild(child) {
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      nodes.forEach((node) => this.appendChild(node));
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      }
      this.isConnected = false;
    }
    attachShadow() {
      const shadow = {
        innerHTML: "",
        querySelector: (sel) => {
          const el = new FakeElement("button");
          el.value = "";
          el.options = [];
          el.textContent = "";
          el.disabled = false;
          el.hidden = true;
          el.replaceChildren = () => {};
          el.querySelectorAll = () => [];
          return el;
        },
        querySelectorAll: () => [],
      };
      return shadow;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      for (const fn of [...(this._listeners.get(ev.type) || [])]) fn(ev);
      return true;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360 };
    }
    getClientRects() {
      return [this.getBoundingClientRect()];
    }
    getAttribute() { return ""; }
    matches(sel) { return sel.toLowerCase() === this.tagName.toLowerCase(); }
    closest() { return null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (sel === '[data-fluxnet-video-overlay="true"]' && child.dataset?.fluxnetVideoOverlay === "true") out.push(child);
          if (sel === "video" && child.tagName === "VIDEO") out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }
  class FakeVideoElement extends FakeElement {
    constructor() {
      super("video");
      this.currentSrc = "blob:https://www.youtube.com/abc";
      this.src = "";
      this.videoWidth = 320;
      this.videoHeight = 240;
      this.readyState = 4;
      this.duration = 19;
    }
  }

  const root = new FakeElement("html");
  const container = new FakeElement("div");
  const video = new FakeVideoElement();
  container.appendChild(video);
  root.appendChild(container);

  const docListeners = new Map();
  const doc = {
    documentElement: root,
    body: root,
    title: "Me at the zoo",
    createElement: (tag) => new FakeElement(tag),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t).add(fn);
    },
    removeEventListener: (t, fn) => { docListeners.get(t)?.delete(fn); },
    dispatchEvent: (ev) => {
      for (const fn of [...(docListeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
  };

  let activeMutationObservers = 0;
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() { activeMutationObservers += 1; }
    disconnect() { activeMutationObservers -= 1; }
  }
  class FakeResizeObserver {
    observe() {}
    disconnect() {}
  }

  const makeWorld = () => {
    const win = {
      document: doc,
      Element: FakeElement,
      HTMLVideoElement: FakeVideoElement,
      HTMLSourceElement: class extends FakeElement {},
      MutationObserver: FakeMutationObserver,
      ResizeObserver: FakeResizeObserver,
      CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      URL,
      Set,
      Map,
      WeakSet,
      WeakMap,
      Promise,
      console,
      performance: { now: () => 1000, getEntriesByType: () => [], getEntriesByName: () => [] },
      innerWidth: 1280,
      innerHeight: 800,
      location: { href: "https://www.youtube.com/watch?v=jNQXAC9IVRw", hostname: "www.youtube.com", pathname: "/watch", search: "?v=jNQXAC9IVRw" },
      getComputedStyle: () => ({ position: "relative" }),
      requestAnimationFrame: (fn) => fn(),
      queueMicrotask: (fn) => fn(),
      addEventListener() {},
      removeEventListener() {},
      chrome: {
        runtime: {
          id: "clgiddogjgpjllmjgpffopnmighkmhae",
          sendMessage: async () => ({ ok: true, acked: true }),
          onMessage: { addListener() {}, removeListener() {} },
        },
        storage: {
          local: {
            get: async () => ({ settings: { automaticVideoDetection: true, automaticDownloadDetection: true, videoOverlay: true, excludedDomains: [] } }),
          },
        },
      },
    };
    win.window = win;
    win.globalThis = win;
    return vm.createContext(win);
  };

  // First injection (World 1)
  const world1 = makeWorld();
  vm.runInContext(videoSourcesCode, world1);
  vm.runInContext(gestureCode, world1);
  vm.runInContext(contentCode, world1);
  await new Promise((r) => setImmediate(r));
  assert.equal(doc.querySelectorAll('[data-fluxnet-video-overlay="true"]').length, 1, "1 overlay after initial inject");
  const initialObservers = activeMutationObservers;
  assert.ok(initialObservers >= 1, "at least 1 active observer after initial inject");

  // Simulate extension reload: World 2 is a brand-new isolated world sharing the same DOM
  const world2 = makeWorld();
  vm.runInContext(videoSourcesCode, world2);
  vm.runInContext(gestureCode, world2);
  vm.runInContext(contentCode, world2);
  await new Promise((r) => setImmediate(r));

  assert.equal(doc.querySelectorAll('[data-fluxnet-video-overlay="true"]').length, 1, "still strictly 1 overlay after reload takeover");
  assert.equal(activeMutationObservers, initialObservers, "old observers disconnected; no leaked observers remain");

  // Also test same-world re-injection (must not throw SyntaxError or duplicate overlays)
  vm.runInContext(videoSourcesCode, world2);
  vm.runInContext(gestureCode, world2);
  vm.runInContext(contentCode, world2);
  await new Promise((r) => setImmediate(r));
  assert.equal(doc.querySelectorAll('[data-fluxnet-video-overlay="true"]').length, 1, "still strictly 1 overlay after same-world re-injection");
  assert.equal(activeMutationObservers, initialObservers, "still zero leaked observers after same-world re-injection");
});

test("part 25: overlay button avoids overlapping player top-right controls and repositions when controls auto-hide", async () => {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const contentCode = readFileSync(new URL("../content.js", import.meta.url), "utf8");
  const videoSourcesCode = readFileSync(new URL("../video-sources.js", import.meta.url), "utf8");
  const gestureCode = readFileSync(new URL("../download-gesture.js", import.meta.url), "utf8");

  const noop = () => {};
  const ctx = vm.createContext({
    document: {
      documentElement: { dataset: {}, append() {} },
      body: {},
      title: "",
      createElement: () => ({ dataset: {}, style: {}, attachShadow: () => ({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] }) }),
      querySelectorAll: () => [],
      addEventListener: noop,
      removeEventListener: noop,
      dispatchEvent: () => true,
    },
    Element: class {},
    HTMLVideoElement: class {},
    HTMLSourceElement: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
    URL, Set, Map, WeakSet, WeakMap, Promise, console,
    innerWidth: 1280, innerHeight: 800,
    performance: { now: () => 0, getEntriesByType: () => [], getEntriesByName: () => [] },
    location: { href: "https://www.youtube.com/watch?v=jNQXAC9IVRw", hostname: "www.youtube.com", pathname: "/watch", search: "?v=jNQXAC9IVRw" },
    requestAnimationFrame: noop,
    queueMicrotask: noop,
    addEventListener: noop,
    removeEventListener: noop,
    chrome: {
      runtime: { sendMessage: async () => ({ ok: true }), onMessage: { addListener: noop, removeListener: noop } },
      storage: { local: { get: async () => ({}) } },
    },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(videoSourcesCode, ctx);
  vm.runInContext(gestureCode, ctx);
  vm.runInContext(contentCode, ctx);

  const { computeOverlayViewportPosition } = ctx.FluxNetOverlayPlacement;
  const videoRect = { left: 100, top: 60, right: 740, bottom: 420, width: 640, height: 360 };
  const overlaps = (pos, c) =>
    pos.left < c.right && pos.left + 28 > c.left && pos.top < c.bottom && pos.top + 28 > c.top;
  const insideVideo = (pos) =>
    pos.left >= videoRect.left + 8
    && pos.left + 28 <= videoRect.right - 8
    && pos.top >= videoRect.top + 8
    && pos.top + 28 <= videoRect.bottom - 8;

  // 1. Controls auto-hidden (no visible controls): sits at default top-right with 8px pad
  const clearPos = computeOverlayViewportPosition(videoRect, []);
  assert.equal(clearPos.left, 740 - 28 - 8);
  assert.equal(clearPos.top, 60 + 8);
  assert.equal(insideVideo(clearPos), true);

  // 2. YouTube top-right ⋮ More actions button present: shifts left cleanly beside it
  const ytMenu = { left: 696, top: 68, right: 732, bottom: 104 };
  const ytPos = computeOverlayViewportPosition(videoRect, [ytMenu]);
  assert.equal(overlaps(ytPos, ytMenu), false, "must not overlap YouTube ⋮ menu");
  assert.equal(ytPos.left, ytMenu.left - 28 - 6);
  assert.equal(ytPos.top, 68);
  assert.equal(insideVideo(ytPos), true);

  // 3. Facebook / Instagram Reels: two top-right controls (⋮ + Mute): shifts left past both
  const fbControls = [
    { left: 696, top: 68, right: 732, bottom: 104 },
    { left: 652, top: 68, right: 688, bottom: 104 },
  ];
  const fbPos = computeOverlayViewportPosition(videoRect, fbControls);
  for (const c of fbControls) {
    assert.equal(overlaps(fbPos, c), false, "must not overlap any Facebook/Instagram control");
  }
  assert.equal(insideVideo(fbPos), true);

  // 4. Crowded top bar across narrow Reel frame: drops below top controls, still strictly inside video
  const narrowReel = { left: 100, top: 60, right: 320, bottom: 460, width: 220, height: 400 };
  const crowdedTop = [
    { left: 108, top: 68, right: 200, bottom: 100 },
    { left: 204, top: 68, right: 312, bottom: 100 },
  ];
  const crowdedPos = computeOverlayViewportPosition(narrowReel, crowdedTop);
  for (const c of crowdedTop) {
    assert.equal(overlaps(crowdedPos, c), false, "must not overlap crowded top bar");
  }
  assert.ok(crowdedPos.top >= 100 + 6, "drops below top controls when entire top edge is occupied");
  assert.ok(crowdedPos.left >= narrowReel.left + 8 && crowdedPos.left + 28 <= narrowReel.right - 8);
});

test("part 27 & 28: connect on first load, retry until app starts, reconnect after drop, and popup has no detected video list", async () => {
  const { readFileSync } = await import("node:fs");

  // 1. Part 28: popup.html & popup.js have NO "Detected video resources" list or "Send to FluxNet" cards
  const popupHtml = readFileSync(new URL("../popup.html", import.meta.url), "utf8");
  const popupJs = readFileSync(new URL("../popup.js", import.meta.url), "utf8");
  assert.doesNotMatch(popupHtml, /Detected video resources/i);
  assert.doesNotMatch(popupHtml, /id="resources"/i);
  assert.doesNotMatch(popupJs, /Send to FluxNet/i);
  assert.doesNotMatch(popupJs, /renderResources/i);
  // Keeps the FluxNet header and live status, without popup controls or detection copy.
  assert.match(popupHtml, /FluxNet/);
  assert.match(popupHtml, /id="connection"/);
  assert.match(popupHtml, /never collects passwords or login data/i);
  assert.match(popupJs, /Connected to FluxNet/);
  assert.match(popupJs, /Not running/);

  // 2. Part 27: connect-on-first-load, retry-until-app-starts, and reconnect-after-drop
  const harness = await createBackgroundScriptHarness();
  const { dispatchRuntimeMessage, localStore } = harness;
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(localStore.fluxnetConnected, true, "connects automatically on first load");

  const createdAlarms = [];
  globalThis.chrome.alarms.create = async (name, info) => {
    createdAlarms.push({ name, info });
  };
  globalThis.chrome.alarms.clear = async () => true;

  // 2a. Connect on first load (single-flight coalesces concurrent calls)
  let appRunning = true;
  let pingCalls = 0;
  globalThis.chrome.runtime.sendNativeMessage = (_host, message, callback) => {
    if (message?.action === "ping") {
      pingCalls += 1;
      if (appRunning) {
        setImmediate(() => callback({ ok: true, useBrowserLogin: false }));
      } else {
        globalThis.chrome.runtime.lastError = { message: "Specified native messaging host not found." };
        setImmediate(() => {
          callback(undefined);
          globalThis.chrome.runtime.lastError = null;
        });
      }
      return;
    }
    setImmediate(() => callback({ ok: true, handoffAck: true }));
  };

  const [r1, r2] = await Promise.all([
    dispatchRuntimeMessage({ type: "fluxnet:connection-status", refresh: true }),
    dispatchRuntimeMessage({ type: "fluxnet:connection-status", refresh: true }),
  ]);
  assert.equal(r1?.connected, true);
  assert.equal(r2?.connected, true);
  assert.equal(pingCalls, 1, "concurrent startup calls must coalesce into 1 single-flight ping");
  assert.equal(localStore.fluxnetConnected, true);
  assert.ok(
    createdAlarms.some((a) => a.name === "fluxnet-native-health-check" && a.info?.delayInMinutes <= 0.5),
    "heartbeat alarm must be scheduled at <= 30s",
  );

  // 2b. App quits (connection drops) -> status flips false, reconnect alarm arms, never gives up after 6 attempts
  appRunning = false;
  for (let attempt = 0; attempt < 7; attempt += 1) {
    const resp = await dispatchRuntimeMessage({ type: "fluxnet:connection-status", refresh: true });
    assert.equal(resp?.connected, false);
  }
  assert.equal(localStore.fluxnetConnected, false);
  assert.ok(localStore.reconnectAttempt >= 7, "retry loop must never stop after 6 attempts");
  assert.ok(
    createdAlarms.some((a) => a.name === "fluxnet-native-reconnect" && a.info?.delayInMinutes <= 0.5),
    "reconnect alarm must stay armed for automatic recovery",
  );

  // 2c. App starts later -> next heartbeat/reconnect connects automatically without manual reload
  appRunning = true;
  const reconnected = await dispatchRuntimeMessage({ type: "fluxnet:connection-status", refresh: true });
  assert.equal(reconnected?.connected, true);
  assert.equal(localStore.fluxnetConnected, true);
  assert.equal(localStore.reconnectAttempt, 0);
});

test("part 29: Facebook Reels sibling overlay ⋮, aria-label More options, both-sides top controls, and hover anti-oscillation", async () => {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const contentCode = readFileSync(new URL("../content.js", import.meta.url), "utf8");
  const videoSourcesCode = readFileSync(new URL("../video-sources.js", import.meta.url), "utf8");
  const gestureCode = readFileSync(new URL("../download-gesture.js", import.meta.url), "utf8");

  class MockEl {
    constructor(tag, { rect, role = "", ariaLabel = "", opacity = "1", cursor = "default", position = "static" } = {}) {
      this.tagName = tag.toUpperCase();
      this._rect = rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      this._role = role;
      this._ariaLabel = ariaLabel;
      this._style = { display: "block", visibility: "visible", opacity, cursor, position };
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.hidden = false;
      this.dataset = {};
    }
    append(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    getBoundingClientRect() { return this._rect; }
    getAttribute(name) {
      if (name === "role") return this._role || null;
      if (name === "aria-label") return this._ariaLabel || null;
      return null;
    }
    matches(selector) {
      if (selector.includes('role="button"') && this._role === "button") return true;
      if (selector.includes("button") && this.tagName === "BUTTON") return true;
      if (selector.includes('aria-label*="More"') && /more/i.test(this._ariaLabel)) return true;
      if (selector.includes('aria-label*="Option"') && /option/i.test(this._ariaLabel)) return true;
      if (selector.includes('aria-label*="Search"') && /search/i.test(this._ariaLabel)) return true;
      return false;
    }
    closest() { return null; }
    querySelectorAll(sel) {
      const results = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (sel === "div, span, a" && ["DIV", "SPAN", "A"].includes(child.tagName)) results.push(child);
          else if (sel !== "div, span, a" && (child.matches(sel) || child._ariaLabel)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }
  }

  const noop = () => {};
  const ctx = vm.createContext({
    document: {
      documentElement: { dataset: {}, append() {} },
      body: {},
      title: "",
      createElement: () => ({ dataset: {}, style: {}, attachShadow: () => ({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] }) }),
      querySelectorAll: () => [],
      addEventListener: noop,
      removeEventListener: noop,
      dispatchEvent: () => true,
    },
    Element: MockEl,
    HTMLVideoElement: MockEl,
    HTMLSourceElement: MockEl,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
    getComputedStyle: (el) => el?._style || { display: "block", visibility: "visible", opacity: "1", cursor: "default", position: "static" },
    URL, Set, Map, WeakSet, WeakMap, Promise, console,
    innerWidth: 1280, innerHeight: 800,
    performance: { now: () => 0, getEntriesByType: () => [], getEntriesByName: () => [] },
    location: { href: "https://www.facebook.com/reel/123456789", hostname: "www.facebook.com", pathname: "/reel/123456789", search: "" },
    requestAnimationFrame: noop,
    queueMicrotask: noop,
    addEventListener: noop,
    removeEventListener: noop,
    chrome: {
      runtime: { sendMessage: async () => ({ ok: true }), onMessage: { addListener: noop, removeListener: noop } },
      storage: { local: { get: async () => ({}) } },
    },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(videoSourcesCode, ctx);
  vm.runInContext(gestureCode, ctx);
  vm.runInContext(contentCode, ctx);

  const { computeOverlayViewportPosition, resolveStableOverlayPosition, collectTopPlayerControls } = ctx.FluxNetOverlayPlacement;
  const overlaps = (pos, c) =>
    pos.left < c.right && pos.left + 28 > c.left && pos.top < c.bottom && pos.top + 28 > c.top;

  // (a) FB-Reels tile: ⋮ is a div[role="button"] inside a SIBLING overlay container, appearing on hover (opacity 0 -> 1)
  const reelRect = { left: 100, top: 60, right: 380, bottom: 540, width: 280, height: 480 };
  const tileRoot = new MockEl("div", { rect: reelRect });
  const videoLayer = new MockEl("div", { rect: reelRect });
  const videoEl = new MockEl("video", { rect: reelRect });
  videoLayer.append(videoEl);
  const siblingChromeLayer = new MockEl("div", { rect: reelRect, opacity: "0" });
  const fbMoreDots = new MockEl("div", {
    rect: { left: 336, top: 68, right: 372, bottom: 104, width: 36, height: 36 },
    role: "button",
    cursor: "pointer",
  });
  siblingChromeLayer.append(fbMoreDots);
  tileRoot.append(videoLayer);
  tileRoot.append(siblingChromeLayer);

  // Before hover: sibling chrome opacity is 0 -> no visible controls -> top-right default
  assert.equal(collectTopPlayerControls(videoEl, reelRect).length, 0);
  // On hover: sibling chrome opacity transitions 0 -> 1 -> ⋮ detected in sibling layer -> icon shifts left with zero overlap
  siblingChromeLayer._style.opacity = "1";
  const detectedSiblingControls = collectTopPlayerControls(videoEl, reelRect);
  assert.equal(detectedSiblingControls.length, 1, "must detect div[role=button] in sibling overlay container");
  const posAfterHover = computeOverlayViewportPosition(reelRect, detectedSiblingControls);
  assert.equal(overlaps(posAfterHover, fbMoreDots._rect), false, "icon must not overlap FB Reels sibling ⋮");
  assert.ok(posAfterHover.left <= fbMoreDots._rect.left - 28 - 6, "icon shifts cleanly left of ⋮");

  // (b) ⋮ matched ONLY by aria-label="More options" (plain div, no role="button")
  const ariaRoot = new MockEl("div", { rect: reelRect });
  const ariaVideo = new MockEl("video", { rect: reelRect });
  const ariaMore = new MockEl("div", {
    rect: { left: 336, top: 68, right: 372, bottom: 104, width: 36, height: 36 },
    ariaLabel: "More options",
  });
  ariaRoot.append(ariaVideo);
  ariaRoot.append(ariaMore);
  const ariaControls = collectTopPlayerControls(ariaVideo, reelRect);
  assert.equal(ariaControls.length, 1, "must match control by aria-label='More options'");
  const ariaPos = computeOverlayViewportPosition(reelRect, ariaControls);
  assert.equal(overlaps(ariaPos, ariaMore._rect), false);

  // (c) Opened FB Reel with BOTH top-left Search/Back AND top-right ⋮/Mute -> top-left fallback must NEVER land on Search
  const narrowOpenedReel = { left: 100, top: 60, right: 300, bottom: 520, width: 200, height: 460 };
  const bothSidesControls = [
    { left: 108, top: 68, right: 164, bottom: 104 }, // top-left Search + Back
    { left: 170, top: 68, right: 230, bottom: 104 }, // top-center label/chip
    { left: 236, top: 68, right: 292, bottom: 104 }, // top-right ⋮ + Mute
  ];
  const bothSidesPos = computeOverlayViewportPosition(narrowOpenedReel, bothSidesControls);
  for (const c of bothSidesControls) {
    assert.equal(overlaps(bothSidesPos, c), false, "must never overlap top-left Search or top-right ⋮");
  }
  assert.ok(bothSidesPos.left >= narrowOpenedReel.left + 8 && bothSidesPos.left + 28 <= narrowOpenedReel.right - 8);
  assert.ok(bothSidesPos.top >= narrowOpenedReel.top + 8 && bothSidesPos.top + 28 <= narrowOpenedReel.bottom - 8);

  // (d) Anti-oscillation under hover show/hide flicker: position changes AT MOST ONCE while pointer stays over player
  const overlayState = {};
  const hoverControls = [
    { left: 108, top: 68, right: 148, bottom: 104 }, // top-left Search
    { left: 336, top: 68, right: 372, bottom: 104 }, // top-right ⋮
  ];
  const positions = [];
  // Step 1: initial idle (controls hidden, pointer outside)
  positions.push(resolveStableOverlayPosition(overlayState, reelRect, [], { now: 1000, pointerInside: false }));
  // Step 2: pointer enters player, controls appear -> icon moves ONCE to free spot
  positions.push(resolveStableOverlayPosition(overlayState, reelRect, hoverControls, { now: 1100, pointerInside: true }));
  // Step 3: hover target flickers -> controls momentarily hide while pointer is still over player -> MUST STAY PUT
  positions.push(resolveStableOverlayPosition(overlayState, reelRect, [], { now: 1200, pointerInside: true }));
  // Step 4: controls reappear -> STILL in same free spot (zero jump)
  positions.push(resolveStableOverlayPosition(overlayState, reelRect, hoverControls, { now: 1300, pointerInside: true }));
  // Step 5: controls hide again while pointer still inside -> STILL in same free spot
  positions.push(resolveStableOverlayPosition(overlayState, reelRect, [], { now: 1400, pointerInside: true }));

  let transitions = 0;
  for (let i = 1; i < positions.length; i += 1) {
    if (positions[i].left !== positions[i - 1].left || positions[i].top !== positions[i - 1].top) {
      transitions += 1;
    }
  }
  assert.equal(transitions, 1, "icon must move at most once during hover-driven show/hide flicker (no oscillation)");
  for (const c of hoverControls) {
    assert.equal(overlaps(positions[1], c), false, "settled position must not overlap any control");
  }
});

test("part 30: sticky placement never returns on clear, locks while cursor is on icon or popup is open, moves once on overlap", async () => {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const contentCode = readFileSync(new URL("../content.js", import.meta.url), "utf8");
  const videoSourcesCode = readFileSync(new URL("../video-sources.js", import.meta.url), "utf8");
  const gestureCode = readFileSync(new URL("../download-gesture.js", import.meta.url), "utf8");

  const noop = () => {};
  const ctx = vm.createContext({
    document: {
      documentElement: { dataset: {}, append() {} },
      body: {},
      title: "",
      createElement: () => ({ dataset: {}, style: {}, attachShadow: () => ({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] }) }),
      querySelectorAll: () => [],
      addEventListener: noop,
      removeEventListener: noop,
      dispatchEvent: () => true,
    },
    Element: class {},
    HTMLVideoElement: class {},
    HTMLSourceElement: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
    URL, Set, Map, WeakSet, WeakMap, Promise, console,
    innerWidth: 1280, innerHeight: 800,
    performance: { now: () => 0, getEntriesByType: () => [], getEntriesByName: () => [] },
    location: { href: "https://www.facebook.com/reel/123456789", hostname: "www.facebook.com", pathname: "/reel/123456789", search: "" },
    requestAnimationFrame: noop,
    queueMicrotask: noop,
    addEventListener: noop,
    removeEventListener: noop,
    chrome: {
      runtime: { sendMessage: async () => ({ ok: true }), onMessage: { addListener: noop, removeListener: noop } },
      storage: { local: { get: async () => ({}) } },
    },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(videoSourcesCode, ctx);
  vm.runInContext(gestureCode, ctx);
  vm.runInContext(contentCode, ctx);

  const { resolveStableOverlayPosition } = ctx.FluxNetOverlayPlacement;
  const reelRect = { left: 100, top: 60, right: 380, bottom: 540, width: 280, height: 480 };
  const topRightMenu = { left: 336, top: 68, right: 372, bottom: 104 };
  const topLeftSearch = { left: 108, top: 68, right: 148, bottom: 104 };
  const overlaps = (pos, c) =>
    pos.left < c.right && pos.left + 28 > c.left && pos.top < c.bottom && pos.top + 28 > c.top;

  // (a) Cursor rests on the icon while controls hide and reappear repeatedly -> ZERO icon moves
  const overlayA = { pointerOverIcon: true };
  const settledA = resolveStableOverlayPosition(overlayA, reelRect, [topLeftSearch, topRightMenu]);
  assert.equal(overlaps(settledA, topRightMenu), false);
  assert.equal(overlaps(settledA, topLeftSearch), false);
  let movesA = 0;
  let prevA = settledA;
  for (const controls of [[], [topLeftSearch, topRightMenu], [], [topRightMenu], [], [topLeftSearch, topRightMenu]]) {
    const next = resolveStableOverlayPosition(overlayA, reelRect, controls, { pointerOnIcon: true });
    if (next.left !== prevA.left || next.top !== prevA.top) movesA += 1;
    prevA = next;
  }
  assert.equal(movesA, 0, "cursor resting on icon must produce ZERO moves across repeated control hide/show cycles");

  // (b) Control appears overlapping settled spot -> EXACTLY ONE move to free spot, then sticky forever even when controls hide
  const overlayB = {};
  const initB = resolveStableOverlayPosition(overlayB, reelRect, []); // initially at top-right (344, 68)
  const afterOverlapB = resolveStableOverlayPosition(overlayB, reelRect, [topRightMenu]); // overlaps -> moves ONCE left
  assert.equal(overlaps(afterOverlapB, topRightMenu), false);
  assert.notEqual(afterOverlapB.left, initB.left);
  let extraMovesB = 0;
  let prevB = afterOverlapB;
  for (const controls of [[], [topRightMenu], [], [], [topRightMenu], []]) {
    const next = resolveStableOverlayPosition(overlayB, reelRect, controls, { pointerOnIcon: false });
    if (next.left !== prevB.left || next.top !== prevB.top) extraMovesB += 1;
    prevB = next;
  }
  assert.equal(extraMovesB, 0, "once moved to a free spot, icon stays sticky through further hide/show cycles");

  // (c) Popup open while controls cycle (even overlapping its spot) -> ZERO moves
  const overlayC = { panel: { hidden: false } };
  const initC = resolveStableOverlayPosition(overlayC, reelRect, []);
  let movesC = 0;
  let prevC = initC;
  for (const controls of [[topRightMenu], [], [topLeftSearch, topRightMenu], []]) {
    const next = resolveStableOverlayPosition(overlayC, reelRect, controls);
    if (next.left !== prevC.left || next.top !== prevC.top) movesC += 1;
    prevC = next;
  }
  assert.equal(movesC, 0, "icon must never move while its popup is open");
});

test("part 31 & 32: instant File Info contract, pre-discovery dedup, outside pointerdown/Escape close, single popup, and zero leaked listeners", async () => {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");

  // 1. Part 31 frontend contract: no Preparing window/state, inline async size, early Start Download, Cancel aborts discovery
  const standaloneSrc = readFileSync(new URL("../../src/StandaloneDownloadDialog.tsx", import.meta.url), "utf8");
  const dialogsSrc = readFileSync(new URL("../../src/DownloadDialogs.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(standaloneSrc, /dialog-preparing|kind:\s*"preparing"/);
  assert.match(standaloneSrc, /pendingEarlyActionRef/);
  assert.match(standaloneSrc, /cancel_website_discovery/);
  assert.match(dialogsSrc, /discovering \? "Checking…" : "Unknown"/);

  // 2. Part 31 background pre-discover dedup (discovery call count = 1 across repeated popup opens)
  const bgHarness = await createBackgroundScriptHarness();
  const { dispatchRuntimeMessage } = bgHarness;
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  let preDiscoverNativeCalls = 0;
  globalThis.chrome.runtime.sendNativeMessage = (_host, message, callback) => {
    if (message?.action === "preDiscover") {
      preDiscoverNativeCalls += 1;
      setImmediate(() => callback({ ok: true }));
      return;
    }
    setImmediate(() => callback({ ok: true, useBrowserLogin: false, handoffAck: true }));
  };
  const pd1 = await dispatchRuntimeMessage({
    type: "fluxnet:pre-discover",
    url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
    pageTitle: "Me at the zoo",
  }, { tab: { id: 9, title: "Me at the zoo" } });
  const pd2 = await dispatchRuntimeMessage({
    type: "fluxnet:pre-discover",
    url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
    pageTitle: "Me at the zoo",
  }, { tab: { id: 9, title: "Me at the zoo" } });
  assert.equal(pd1?.ok, true);
  assert.equal(pd2?.ok, true);
  assert.equal(preDiscoverNativeCalls, 1, "repeated popup opens reuse pre-discovery (call count = 1)");

  // 3. Part 32: outside pointerdown (capture + composedPath), inside clicks, toggle no double-toggle, Escape, single popup, zero leaked listeners
  const contentCode = readFileSync(new URL("../content.js", import.meta.url), "utf8");
  const videoSourcesCode = readFileSync(new URL("../video-sources.js", import.meta.url), "utf8");
  const gestureCode = readFileSync(new URL("../download-gesture.js", import.meta.url), "utf8");

  class FakeNode {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.dataset = {};
      this.style = { setProperty() {}, removeProperty() {} };
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.hidden = false;
      this.disabled = false;
      this.value = "";
      this.textContent = "";
      this.options = [];
      this._listeners = new Map();
    }
    appendChild(c) { c.parentElement = this; c.isConnected = true; this.children.push(c); return c; }
    append(...nodes) { nodes.forEach((n) => this.appendChild(n)); }
    replaceChildren(...nodes) { this.children = []; nodes.forEach((n) => this.appendChild(n)); }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      }
      this.isConnected = false;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
    dispatchEvent(ev) {
      for (const fn of [...(this._listeners.get(ev.type) || [])]) fn(ev);
      return true;
    }
    getBoundingClientRect() { return { left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360 }; }
    getClientRects() { return [this.getBoundingClientRect()]; }
    getAttribute() { return ""; }
    matches(sel) { return sel.toLowerCase() === this.tagName.toLowerCase(); }
    closest() { return null; }
    attachShadow() {
      const toggle = new FakeNode("button");
      const panel = new FakeNode("div");
      panel.hidden = true;
      const quality = new FakeNode("select");
      const format = new FakeNode("select");
      const download = new FakeNode("button");
      const status = new FakeNode("div");
      this._shadowParts = { toggle, panel, quality, format, download, status };
      return {
        innerHTML: "",
        querySelector: (s) => ({
          ".toggle": toggle,
          ".panel": panel,
          ".quality": quality,
          ".format": format,
          ".download": download,
          ".status": status,
        }[s] || new FakeNode("div")),
        querySelectorAll: () => [],
      };
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (sel === '[data-fluxnet-video-overlay="true"]' && c.dataset?.fluxnetVideoOverlay === "true") out.push(c);
          if (sel === "video" && c.tagName === "VIDEO") out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }
  class FakeVideo extends FakeNode {
    constructor(src) {
      super("video");
      this.currentSrc = src;
      this.src = "";
      this.videoWidth = 320;
      this.videoHeight = 240;
      this.readyState = 4;
      this.duration = 19;
    }
  }

  const root = new FakeNode("html");
  const c1 = new FakeNode("div");
  const v1 = new FakeVideo("blob:https://www.youtube.com/v1");
  c1.append(v1);
  const c2 = new FakeNode("div");
  const v2 = new FakeVideo("blob:https://www.youtube.com/v2");
  c2.append(v2);
  root.append(c1, c2);

  const docCaptureListeners = new Map();
  const docListeners = new Map();
  const doc = {
    documentElement: root,
    body: root,
    title: "Two videos",
    createElement: (tag) => new FakeNode(tag),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener: (type, fn, capture) => {
      const target = capture === true ? docCaptureListeners : docListeners;
      if (!target.has(type)) target.set(type, new Set());
      target.get(type).add(fn);
    },
    removeEventListener: (type, fn, capture) => {
      const target = capture === true ? docCaptureListeners : docListeners;
      target.get(type)?.delete(fn);
    },
    dispatchEvent: (ev, capture = false) => {
      const target = capture ? docCaptureListeners : docListeners;
      for (const fn of [...(target.get(ev.type) || [])]) fn(ev);
      return true;
    },
  };

  const sentMessages = [];
  const win = {
    document: doc,
    Element: FakeNode,
    HTMLVideoElement: FakeVideo,
    HTMLSourceElement: class extends FakeNode {},
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
    URL, Set, Map, WeakSet, WeakMap, Promise, console,
    innerWidth: 1280, innerHeight: 800,
    performance: { now: () => 1000, getEntriesByType: () => [], getEntriesByName: () => [] },
    location: { href: "https://www.youtube.com/watch?v=jNQXAC9IVRw", hostname: "www.youtube.com", pathname: "/watch", search: "?v=jNQXAC9IVRw" },
    getComputedStyle: () => ({ position: "relative" }),
    requestAnimationFrame: (fn) => fn(),
    queueMicrotask: (fn) => fn(),
    addEventListener() {},
    removeEventListener() {},
    chrome: {
      runtime: {
        id: "clgiddogjgpjllmjgpffopnmighkmhae",
        sendMessage: async (msg) => { sentMessages.push(msg); return { ok: true, acked: true }; },
        onMessage: { addListener() {}, removeListener() {} },
      },
      storage: {
        local: {
          get: async () => ({ settings: { automaticVideoDetection: true, automaticDownloadDetection: true, videoOverlay: true, excludedDomains: [] } }),
        },
      },
    },
  };
  win.window = win;
  win.globalThis = win;
  const ctx = vm.createContext(win);
  vm.runInContext(videoSourcesCode, ctx);
  vm.runInContext(gestureCode, ctx);
  vm.runInContext(contentCode, ctx);
  await new Promise((r) => setImmediate(r));

  const hosts = doc.querySelectorAll('[data-fluxnet-video-overlay="true"]');
  assert.equal(hosts.length, 2, "two videos produce two overlay hosts");
  const [host1, host2] = hosts;
  const clickEv = () => ({ type: "click", preventDefault() {}, stopPropagation() {} });

  // Open popup 1 -> triggers pre-discover & attaches capture listeners
  host1._shadowParts.toggle.dispatchEvent(clickEv());
  assert.equal(host1._shadowParts.panel.hidden, false, "popup 1 opens on icon click");
  assert.equal(docCaptureListeners.get("pointerdown")?.size || 0, 1);
  assert.equal(docCaptureListeners.get("keydown")?.size || 0, 1);
  assert.ok(sentMessages.some((m) => m?.type === "fluxnet:pre-discover"), "opening popup starts pre-discovery");

  // Inside pointerdown (composedPath includes host1) must NOT close popup 1
  doc.dispatchEvent({ type: "pointerdown", composedPath: () => [host1._shadowParts.panel, host1, root] }, true);
  assert.equal(host1._shadowParts.panel.hidden, false, "inside pointerdown keeps popup open");

  // Icon toggle click (pointerdown inside host1 followed by click on toggle) must close cleanly (no double-toggle)
  doc.dispatchEvent({ type: "pointerdown", composedPath: () => [host1._shadowParts.toggle, host1, root] }, true);
  host1._shadowParts.toggle.dispatchEvent(clickEv());
  assert.equal(host1._shadowParts.panel.hidden, true, "second icon click closes popup without double-toggle");
  assert.equal(docCaptureListeners.get("pointerdown")?.size || 0, 0, "no leaked pointerdown listener after close");
  assert.equal(docCaptureListeners.get("keydown")?.size || 0, 0, "no leaked keydown listener after close");

  // Reopen popup 1, then outside pointerdown (composedPath does NOT include host1) closes it
  host1._shadowParts.toggle.dispatchEvent(clickEv());
  assert.equal(host1._shadowParts.panel.hidden, false);
  doc.dispatchEvent({ type: "pointerdown", composedPath: () => [root] }, true);
  assert.equal(host1._shadowParts.panel.hidden, true, "outside pointerdown closes popup");
  assert.equal(docCaptureListeners.get("pointerdown")?.size || 0, 0, "no leaked listener after outside close");

  // Reopen popup 1, then Escape closes it
  host1._shadowParts.toggle.dispatchEvent(clickEv());
  assert.equal(host1._shadowParts.panel.hidden, false);
  doc.dispatchEvent({ type: "keydown", key: "Escape" }, true);
  assert.equal(host1._shadowParts.panel.hidden, true, "Escape key closes popup");
  assert.equal(docCaptureListeners.get("keydown")?.size || 0, 0, "no leaked keydown listener after Escape");

  // Single popup at a time: opening popup 2 closes popup 1
  host1._shadowParts.toggle.dispatchEvent(clickEv());
  assert.equal(host1._shadowParts.panel.hidden, false);
  host2._shadowParts.toggle.dispatchEvent(clickEv());
  assert.equal(host1._shadowParts.panel.hidden, true, "opening popup 2 closes popup 1");
  assert.equal(host2._shadowParts.panel.hidden, false, "popup 2 is open");

  // Teardown cleans up listeners even if popup 2 was left open
  ctx.window.__fluxnetContentTeardown();
  assert.equal(docCaptureListeners.get("pointerdown")?.size || 0, 0, "no leaked pointerdown listener after teardown");
  assert.equal(docCaptureListeners.get("keydown")?.size || 0, 0, "no leaked keydown listener after teardown");
});

test("part 33 & 34: fixed viewport-clamped quality panel (left/right/bottom flip) and dev-only auto-reload without loops", async () => {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");

  // 1. Part 33: .panel uses position:fixed while icon host remains position:absolute inside frame
  const contentCode = readFileSync(new URL("../content.js", import.meta.url), "utf8");
  const videoSourcesCode = readFileSync(new URL("../video-sources.js", import.meta.url), "utf8");
  const gestureCode = readFileSync(new URL("../download-gesture.js", import.meta.url), "utf8");
  assert.match(contentCode, /\.panel\{position:fixed;/);

  const noop = () => {};
  const ctx = vm.createContext({
    document: {
      documentElement: { dataset: {}, append() {} },
      body: {},
      title: "",
      createElement: () => ({ dataset: {}, style: {}, attachShadow: () => ({ innerHTML: "", querySelector: () => null, querySelectorAll: () => [] }) }),
      querySelectorAll: () => [],
      addEventListener: noop,
      removeEventListener: noop,
      dispatchEvent: () => true,
    },
    Element: class {},
    HTMLVideoElement: class {},
    HTMLSourceElement: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
    URL, Set, Map, WeakSet, WeakMap, Promise, console,
    innerWidth: 1280, innerHeight: 800,
    performance: { now: () => 0, getEntriesByType: () => [], getEntriesByName: () => [] },
    location: { href: "https://www.facebook.com/reel/123", hostname: "www.facebook.com", pathname: "/reel/123", search: "" },
    requestAnimationFrame: noop,
    queueMicrotask: noop,
    addEventListener: noop,
    removeEventListener: noop,
    chrome: {
      runtime: { sendMessage: async () => ({ ok: true }), onMessage: { addListener: noop, removeListener: noop } },
      storage: { local: { get: async () => ({}) } },
    },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(videoSourcesCode, ctx);
  vm.runInContext(gestureCode, ctx);
  vm.runInContext(contentCode, ctx);

  const { computePanelViewportPosition } = ctx.FluxNetOverlayPlacement;
  const vp = { width: 1280, height: 800 };
  const panelSize = { width: 230, height: 210 };

  // Near left edge -> flips right, clamped >= 8px
  const leftEdgePos = computePanelViewportPosition({ left: 16, top: 80, right: 44, bottom: 108 }, panelSize, vp);
  assert.equal(leftEdgePos.left, 16, "flips right when icon is near left edge");
  assert.ok(leftEdgePos.left >= 8 && leftEdgePos.left + 230 <= 1272);

  // Near right edge -> flips left, clamped <= 1280 - 230 - 8
  const rightEdgePos = computePanelViewportPosition({ left: 1244, top: 80, right: 1272, bottom: 108 }, panelSize, vp);
  assert.equal(rightEdgePos.left, 1272 - 230, "flips left when icon is near right edge");
  assert.ok(rightEdgePos.left >= 8 && rightEdgePos.left + 230 <= 1272);

  // Near bottom edge -> opens upward above icon, never clipped
  const bottomEdgePos = computePanelViewportPosition({ left: 600, top: 740, right: 628, bottom: 768 }, panelSize, vp);
  assert.equal(bottomEdgePos.top, 740 - 210 - 6, "opens upward when icon is near bottom edge");
  assert.ok(bottomEdgePos.top >= 8 && bottomEdgePos.top + 210 <= 792);

  // 2. Part 34: dev-only auto-reload (release no-op, skip active download, reload once on hash change, no loop)
  const { checkDevAutoReload } = await import("../background.js");
  let fetchCount = 0;
  let reloadCount = 0;
  const store = {};
  const fakeChrome = {
    storage: {
      local: {
        async get(k) { return { [k]: store[k] }; },
        async set(obj) { Object.assign(store, obj); },
      },
    },
    runtime: {
      reload() { reloadCount += 1; },
    },
  };
  const fakeFetch = async () => {
    fetchCount += 1;
    return { ok: true, async json() { return { hash: "newhash123456789" }; } };
  };

  // Release build does nothing (never fetches or reloads)
  const relRes = await checkDevAutoReload({
    fetchFn: fakeFetch,
    chromeApi: fakeChrome,
    currentMeta: { dev: false, hash: "oldhash000000000", pollUrl: null },
    activeDownloadCount: 0,
  });
  assert.equal(relRes.reloaded, false);
  assert.equal(relRes.reason, "release-or-disabled");
  assert.equal(fetchCount, 0);
  assert.equal(reloadCount, 0);

  // Active download skips reload
  const activeRes = await checkDevAutoReload({
    fetchFn: fakeFetch,
    chromeApi: fakeChrome,
    currentMeta: { dev: true, hash: "oldhash000000000", pollUrl: "http://localhost:1420/extension-dev-reload.json" },
    activeDownloadCount: 1,
  });
  assert.equal(activeRes.reloaded, false);
  assert.equal(activeRes.reason, "active-download");
  assert.equal(reloadCount, 0);

  // Changed hash in dev mode triggers reload ONCE
  const devRes1 = await checkDevAutoReload({
    fetchFn: fakeFetch,
    chromeApi: fakeChrome,
    currentMeta: { dev: true, hash: "oldhash000000000", pollUrl: "http://localhost:1420/extension-dev-reload.json" },
    activeDownloadCount: 0,
  });
  assert.equal(devRes1.reloaded, true);
  assert.equal(reloadCount, 1);

  // Polling same hash again does NOT loop
  const devRes2 = await checkDevAutoReload({
    fetchFn: fakeFetch,
    chromeApi: fakeChrome,
    currentMeta: { dev: true, hash: "oldhash000000000", pollUrl: "http://localhost:1420/extension-dev-reload.json" },
    activeDownloadCount: 0,
  });
  assert.equal(devRes2.reloaded, false);
  assert.equal(devRes2.reason, "already-reloaded-hash");
  assert.equal(reloadCount, 1);
});

test("Part 35: formatWebsiteDiscoveryError gives honest messages — only advises sign-in for login-gating", async () => {
  const { formatWebsiteDiscoveryError } = await import("../../src/websiteDownload.mjs");

  // 1. Format-unavailable error must NOT advise signing in
  const fmtErr = formatWebsiteDiscoveryError(
    "Video information could not be retrieved (yt-dlp exit code 1): ERROR: [youtube] CPM-xtdY7TI: Requested format is not available.",
    true,
  );
  assert.match(fmtErr, /format/i);
  assert.doesNotMatch(fmtErr, /signed in|sign in|browser login/i);

  // 2. Login-gated error with toggle OFF advises enabling browser login
  const loginOff = formatWebsiteDiscoveryError(
    "ERROR: [youtube] abc: Sign in to confirm you're not a bot",
    false,
  );
  assert.match(loginOff, /Use browser login for downloads/i);

  // 3. Login-gated error with toggle ON advises verifying Chrome sign-in
  const loginOn = formatWebsiteDiscoveryError(
    "ERROR: [facebook] 123: This video is private. Login required.",
    true,
  );
  assert.match(loginOn, /signed in to this site in Chrome/i);

  // 4. Generic non-login error (e.g. timeout) does NOT falsely advise sign-in
  const timeoutErr = formatWebsiteDiscoveryError("Video discovery timed out.", true);
  assert.doesNotMatch(timeoutErr, /signed in|browser login/i);
});

test("Part 36: YouTube icon responds on 10 consecutive SPA videos without refresh (zero silent clicks)", async () => {
  const loc = {
    href: "https://www.youtube.com/watch?v=ytVid01",
    origin: "https://www.youtube.com",
    hostname: "www.youtube.com",
    pathname: "/watch",
    search: "?v=ytVid01",
  };
  const harness = await createContentScriptHarness([], {
    location: loc,
    onSendMessage: async (msg) => ({ ok: true, acked: true, type: msg?.type }),
  });

  // Single recycled <video> element just like real YouTube SPA
  const video = new harness.MockVideo({ paused: false });
  video.videoWidth = 1280;
  video.videoHeight = 720;
  video.currentSrc = "blob:https://www.youtube.com/uuid-01";
  video.src = video.currentSrc;
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  assert.equal(harness.hosts.length, 1, "should attach 1 overlay to the YouTube video");
  const shadow = harness.hosts[0]._shadow;
  const toggle = shadow.querySelector(".toggle");
  const panel = shadow.querySelector(".panel");
  const downloadBtn = shadow.querySelector(".start");

  for (let i = 1; i <= 10; i += 1) {
    const id = `ytVid${String(i).padStart(2, "0")}`;
    const nextUrl = `https://www.youtube.com/watch?v=${id}`;
    loc.href = nextUrl;
    loc.search = `?v=${id}`;
    harness.document.title = `YouTube Video ${i}`;
    video.currentSrc = `blob:https://www.youtube.com/uuid-${String(i).padStart(2, "0")}`;
    video.src = video.currentSrc;
    // Simulate YouTube SPA navigation event + metadata update on recycled <video>
    harness.document.dispatchEvent({ type: "yt-navigate-finish" });
    for (const fn of video.listeners.get("loadedmetadata") || []) fn({ type: "loadedmetadata" });

    // Click the overlay icon: panel MUST open (no silent click!)
    panel.hidden = true;
    for (const fn of toggle.listeners.get("click") || []) {
      fn({ type: "click", preventDefault() {}, stopPropagation() {} });
    }
    assert.equal(panel.hidden, false, `Video #${i} (${id}): clicking icon must open panel`);
    assert.equal(downloadBtn.disabled, false, `Video #${i} (${id}): download button must be enabled`);

    // Click Download: handoff MUST carry the current video's exact URL
    const beforeCount = harness.sentMessages.length;
    for (const fn of downloadBtn.listeners.get("click") || []) {
      await fn({ type: "click", preventDefault() {}, stopPropagation() {} });
    }
    const handoff = harness.sentMessages
      .slice(beforeCount)
      .find((m) => m?.type === "fluxnet:video-download");
    assert.ok(
      handoff,
      `Video #${i} (${id}): clicking Download must send handoff (status="${shadow.querySelector(".status").textContent}", quality="${shadow.querySelector(".quality").value}")`,
    );
    assert.equal(handoff.url, nextUrl, `Video #${i} (${id}): handoff URL must match current video`);
  }
});

test("Part 38: live connections filter and sort helpers match process, IP, hostname, port, and sort cleanly", async () => {
  const { filterLiveConnections, sortLiveConnections } = await import("../../src/liveConnections.mjs");
  const rows = [
    {
      id: "TCP|100|192.168.1.5:50000|1.1.1.1:443",
      pid: 100,
      processName: "chrome.exe",
      protocol: "TCP",
      localAddress: "192.168.1.5",
      localPort: 50000,
      localEndpoint: "192.168.1.5:50000",
      remoteAddress: "1.1.1.1",
      remotePort: 443,
      remoteEndpoint: "1.1.1.1:443",
      remoteHostname: "one.one.one.one",
      state: "ESTABLISHED",
    },
    {
      id: "UDP|200|0.0.0.0:5353|*:*",
      pid: 200,
      processName: "fluxnet.exe",
      protocol: "UDP",
      localAddress: "0.0.0.0",
      localPort: 5353,
      localEndpoint: "0.0.0.0:5353",
      remoteAddress: "*",
      remotePort: 0,
      remoteEndpoint: "*:*",
      remoteHostname: null,
      state: "LISTENING",
    },
  ];
  assert.equal(filterLiveConnections(rows, "chrome").length, 1);
  assert.equal(filterLiveConnections(rows, "one.one").length, 1);
  assert.equal(filterLiveConnections(rows, "5353").length, 1);
  assert.equal(filterLiveConnections(rows, "1.1.1.1").length, 1);
  assert.equal(filterLiveConnections(rows, "nonexistent").length, 0);

  const byProcessDesc = sortLiveConnections(rows, "process", "desc");
  assert.equal(byProcessDesc[0].processName, "fluxnet.exe");
  const byStateAsc = sortLiveConnections(rows, "state", "asc");
  assert.equal(byStateAsc[0].state, "ESTABLISHED");
});

test("Part 43: stacking-context escape, DOM recycling host recovery, ad->content swap, Shorts scroll, and Home hover-preview", async () => {
  // 1. Stacking-context escape + DOM recycling + Ad->content swap + Shorts scroll
  const loc = {
    href: "https://www.youtube.com/watch?v=mainVid1",
    origin: "https://www.youtube.com",
    hostname: "www.youtube.com",
    pathname: "/watch",
    search: "?v=mainVid1",
  };
  const harness = await createContentScriptHarness([], {
    location: loc,
    onSendMessage: async (msg) => ({ ok: true, acked: true, type: msg?.type }),
  });

  // Simulate YouTube DOM hierarchy: pageWrapper (1280x900) > html5-video-player (640x360) > html5-video-container (640x360) > video (640x360)
  const makeContainer = (w, h) => ({
    style: {},
    children: [],
    parentElement: null,
    isConnected: true,
    append(child) {
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
    },
    getBoundingClientRect: () => ({ left: 20, top: 80, right: 20 + w, bottom: 80 + h, width: w, height: h }),
  });
  const pageWrapper = makeContainer(1280, 900);
  const playerOuter = makeContainer(640, 360);
  const innerContainer = makeContainer(640, 360);
  playerOuter.parentElement = pageWrapper;
  innerContainer.parentElement = playerOuter;

  const video = new harness.MockVideo({ paused: false });
  video.videoWidth = 1280;
  video.videoHeight = 720;
  video.getBoundingClientRect = () => ({ left: 20, top: 80, right: 660, bottom: 440, width: 640, height: 360 });
  video.parentElement = innerContainer;
  video.currentSrc = "blob:https://www.youtube.com/ad-blob-01";
  video.src = video.currentSrc;
  harness.videos.push(video);
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);

  assert.equal(playerOuter.children.length, 1, "host must attach to playerOuter, escaping inner stacking context");
  assert.equal(innerContainer.children.length, 0, "host must NOT stay trapped inside innerContainer");
  assert.equal(pageWrapper.children.length, 0, "host must never escape outside the video frame");
  const host = playerOuter.children[0];
  assert.equal(host.parentElement, playerOuter);

  // 2. DOM recycling detaches host while video stays connected -> positionOverlays re-attaches it
  host.isConnected = false;
  host.parentElement = null;
  playerOuter.children = [];
  while (harness.animationFrames.length > 0) harness.animationFrames.shift()();
  // Trigger another layout pass
  for (const fn of video.listeners.get("resize") || []) fn({ type: "resize" });
  while (harness.animationFrames.length > 0) harness.animationFrames.shift()();
  assert.equal(host.isConnected, true, "detached host must be re-attached automatically");
  assert.equal(host.parentElement, playerOuter);

  // 3. Ad -> main video swap (emptied + durationchange with new blob URL)
  video.currentSrc = "blob:https://www.youtube.com/main-content-blob-02";
  video.src = video.currentSrc;
  for (const fn of video.listeners.get("emptied") || []) fn({ type: "emptied" });
  for (const fn of video.listeners.get("durationchange") || []) fn({ type: "durationchange" });
  const shadow = host._shadow;
  const toggle = shadow.querySelector(".toggle");
  const panel = shadow.querySelector(".panel");
  const startBtn = shadow.querySelector(".start");
  panel.hidden = true;
  for (const fn of toggle.listeners.get("click") || []) fn({ type: "click", preventDefault() {}, stopPropagation() {} });
  assert.equal(panel.hidden, false, "clicking icon after ad->content swap must open panel");

  // 4. Shorts scroll via pushState (no yt-navigate-finish fired)
  loc.href = "https://www.youtube.com/shorts/shortBBB222";
  loc.pathname = "/shorts/shortBBB222";
  loc.search = "";
  harness.document.title = "Short B";
  video.currentSrc = "blob:https://www.youtube.com/short-b-blob";
  video.src = video.currentSrc;
  panel.hidden = true;
  for (const fn of toggle.listeners.get("click") || []) fn({ type: "click", preventDefault() {}, stopPropagation() {} });
  assert.equal(panel.hidden, false, "clicking icon after Shorts scroll must open panel");
  const beforeShort = harness.sentMessages.length;
  for (const fn of startBtn.listeners.get("click") || []) await fn({ type: "click", preventDefault() {}, stopPropagation() {} });
  const shortHandoff = harness.sentMessages.slice(beforeShort).find((m) => m?.type === "fluxnet:video-download");
  assert.equal(shortHandoff?.url, "https://www.youtube.com/shorts/shortBBB222");

  // 5. Home feed hover-preview card resolves card's /watch?v= link instead of homepage URL
  const homeLoc = {
    href: "https://www.youtube.com/",
    origin: "https://www.youtube.com",
    hostname: "www.youtube.com",
    pathname: "/",
    search: "",
  };
  const homeHarness = await createContentScriptHarness([], {
    location: homeLoc,
    onSendMessage: async (msg) => ({ ok: true, acked: true, type: msg?.type }),
  });
  const homeVideo = new homeHarness.MockVideo({ paused: false });
  homeVideo.videoWidth = 640;
  homeVideo.videoHeight = 360;
  homeVideo.currentSrc = "blob:https://www.youtube.com/home-preview-blob";
  homeVideo.src = homeVideo.currentSrc;
  const previewCard = {
    querySelectorAll: () => [{ href: "https://www.youtube.com/watch?v=previewCard99" }],
  };
  homeVideo.closest = (sel) => (sel.includes("ytd-video-preview") ? previewCard : null);
  homeHarness.videos.push(homeVideo);
  homeHarness.mutationObservers[0].callback([{ type: "childList", addedNodes: [homeVideo] }]);
  assert.equal(homeHarness.hosts.length, 1);
  const homeShadow = homeHarness.hosts[0]._shadow;
  assert.equal(
    homeShadow.querySelector(".quality").value,
    "https://www.youtube.com/watch?v=previewCard99",
    "Home feed hover-preview must resolve card's watch URL instead of homepage",
  );
});

test("Part 48: overlay escapes a player stacking context when its icon hit-test is intercepted", async () => {
  const loc = {
    href: "https://www.youtube.com/watch?v=playlistVideo",
    origin: "https://www.youtube.com",
    hostname: "www.youtube.com",
    pathname: "/watch",
    search: "?v=playlistVideo",
  };
  const harness = await createContentScriptHarness([], { location: loc });
  const makeContainer = (w, h) => ({
    style: {},
    children: [],
    parentElement: null,
    isConnected: true,
    append(child) {
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
    },
    getBoundingClientRect: () => ({ left: 20, top: 80, right: 20 + w, bottom: 80 + h, width: w, height: h }),
  });
  const root = harness.document.documentElement;
  const appendToRoot = root.append;
  root.append = (child) => {
    const previousChildren = child.parentElement?.children;
    if (Array.isArray(previousChildren)) {
      const index = previousChildren.indexOf(child);
      if (index >= 0) previousChildren.splice(index, 1);
    }
    child.parentElement = root;
    child.isConnected = true;
    appendToRoot(child);
  };

  const pageWrapper = makeContainer(1280, 900);
  const playerOuter = makeContainer(640, 360);
  const innerContainer = makeContainer(640, 360);
  playerOuter.parentElement = pageWrapper;
  innerContainer.parentElement = playerOuter;
  const video = new harness.MockVideo({ paused: false });
  video.getBoundingClientRect = () => ({ left: 20, top: 80, right: 660, bottom: 440, width: 640, height: 360 });
  video.parentElement = innerContainer;
  video.currentSrc = "blob:https://www.youtube.com/playlist-video";
  video.src = video.currentSrc;
  harness.videos.push(video);

  let host;
  const playlistOverlay = { parentElement: playerOuter };
  const hitTargets = [];
  harness.document.elementFromPoint = () => {
    const hit = host?.parentElement === root ? host : playlistOverlay;
    hitTargets.push(hit);
    return hit;
  };
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);
  host = playerOuter.children[0];
  while (harness.animationFrames.length > 0) harness.animationFrames.shift()();

  assert.deepEqual(hitTargets, [playlistOverlay], "the player-layer icon location is intercepted by page UI");
  assert.equal(host.parentElement, root, "an intercepted host must escape the player's stacking context");
  assert.match(host.style.cssText, /position:fixed/);
  assert.equal(
    harness.document.elementFromPoint(Number.parseFloat(host.style.left) + 14, Number.parseFloat(host.style.top) + 14),
    host,
    "the relocated icon must receive the hit-test",
  );

  const panel = host._shadow.querySelector(".panel");
  const toggle = host._shadow.querySelector(".toggle");
  panel.hidden = true;
  for (const listener of toggle.listeners.get("click") || []) {
    listener({ type: "click", preventDefault() {}, stopPropagation() {} });
  }
  assert.equal(panel.hidden, false, "clicking the reachable icon opens the quality panel");
});

test("Part 44: popup is status-only (no Scan button or Detection settings) and background never sets badge count", async () => {
  const popupHtml = await readFile(new URL("../popup.html", import.meta.url), "utf8");
  const popupJs = await readFile(new URL("../popup.js", import.meta.url), "utf8");
  const bgJs = await readFile(new URL("../background.js", import.meta.url), "utf8");

  assert.doesNotMatch(popupHtml, /Scan this tab|id="scan"/i);
  assert.doesNotMatch(popupHtml, /Detection settings|id="save-settings"/i);
  assert.match(popupHtml, /id="connection"/);
  assert.doesNotMatch(popupHtml, /id="feedback"|Automatic media detection/i);
  assert.match(popupHtml, /fluxnet-logo\.png/);
  assert.doesNotMatch(popupJs, /save-settings|byId\("scan"\)|feedback/);

  assert.doesNotMatch(bgJs, /setBadgeBackgroundColor/);
  assert.doesNotMatch(bgJs, /updateBadge\s*\(/);
  assert.equal((bgJs.match(/setBadgeText/g) ?? []).length, 2);
  assert.equal((bgJs.match(/setBadgeText\?\.\(\{\s*text:\s*""/g) ?? []).length, 2);
  assert.match(bgJs, /onStartup\.addListener\(\(\) => \{\s*void clearActionBadge\(\);/);
  assert.match(bgJs, /onInstalled\.addListener\(\(\) => \{\s*void clearActionBadge\(\);/);
  assert.match(bgJs, /tabs\.onActivated\.addListener\(\(\{ tabId \}\) => \{\s*void clearActionBadge\(tabId\);/);
  assert.match(bgJs, /tabs\.onUpdated\.addListener\(\(tabId, changeInfo, tab\) => \{\s*if \(changeInfo\.status === "loading" \|\| changeInfo\.url\) \{\s*void clearActionBadge\(tabId\);/);
});

test("Part 49: resolveWebsiteEstimatedFileSize sums split video+audio for target height and picks audio for MP3", async () => {
  const { resolveWebsiteEstimatedFileSize } = await import("../../src/websiteDownload.mjs");
  const catalog = {
    title: "Split Demo",
    durationSeconds: 180,
    extractor: "youtube",
    bestAvailable: true,
    formats: [
      { formatId: "140", height: null, hasVideo: false, hasAudio: true, videoCodec: "none", audioCodec: "mp4a.40.2", container: "m4a", fileSize: 3_980_000, requiresSeparateAudio: false },
      { formatId: "18", height: 360, hasVideo: true, hasAudio: true, videoCodec: "avc1", audioCodec: "mp4a", container: "mp4", fileSize: 9_000_000, requiresSeparateAudio: false },
      { formatId: "136", height: 720, hasVideo: true, hasAudio: false, videoCodec: "avc1", audioCodec: "none", container: "mp4", fileSize: 22_000_000, requiresSeparateAudio: true },
    ],
  };

  assert.equal(resolveWebsiteEstimatedFileSize(catalog, "720"), 25_980_000);
  assert.equal(resolveWebsiteEstimatedFileSize(catalog, "mp3"), 3_980_000);
  assert.equal(resolveWebsiteEstimatedFileSize(catalog, "360"), 9_000_000);
  assert.equal(resolveWebsiteEstimatedFileSize(catalog, "bestAvailable"), 25_980_000);

  const standaloneSrc = await readFile(new URL("../../src/StandaloneDownloadDialog.tsx", import.meta.url), "utf8");
  assert.match(standaloneSrc, /resolveWebsiteEstimatedFileSize\(discovered,\s*(?:selectionKey|resolvedSelection)\)/);
  assert.match(standaloneSrc, /preparing:\s*true/);
});

test("Part 52: full 1080p-144p ladder with disabled above-source rungs, downscale estimates, and all 5 audio choices", async () => {
  const {
    buildWebsiteQualityLadder,
    buildWebsiteFormatSelection,
    resolveWebsiteContainerExtension,
    validateWebsiteDestinationPath,
  } = await import("../../src/websiteDownload.mjs");

  // 720p source missing 480p -> 1080p disabled with "Source is 720p", 480p marked downscaled
  const catalog720 = {
    title: "720p Video",
    durationSeconds: 100,
    extractor: "youtube",
    bestAvailable: true,
    formats: [
      { formatId: "136", height: 720, hasVideo: true, hasAudio: false, videoCodec: "avc1", audioCodec: "none", container: "mp4", fileSize: 20_000_000, requiresSeparateAudio: true },
      { formatId: "18", height: 360, hasVideo: true, hasAudio: true, videoCodec: "avc1", audioCodec: "mp4a", container: "mp4", fileSize: 7_000_000, requiresSeparateAudio: false },
      { formatId: "140", height: null, hasVideo: false, hasAudio: true, videoCodec: "none", audioCodec: "mp4a", container: "m4a", fileSize: 2_000_000, requiresSeparateAudio: false },
    ],
  };

  const ladder720 = buildWebsiteQualityLadder(catalog720);
  assert.deepEqual(ladder720.videoRungs.map((r) => r.height), [1080, 720, 480, 360, 240, 144]);
  assert.equal(ladder720.videoRungs[0].disabled, true);
  assert.match(ladder720.videoRungs[0].label, /Source is 720p/);
  assert.equal(ladder720.videoRungs[1].disabled, false);
  assert.equal(ladder720.videoRungs[1].downscaled, false);
  assert.equal(ladder720.videoRungs[2].height, 480);
  assert.equal(ladder720.videoRungs[2].disabled, false);
  assert.equal(ladder720.videoRungs[2].downscaled, true);
  assert.ok(ladder720.videoRungs[2].estimatedBytes > 0);

  // All 5 audio choices present with purpose hints, extensions, and valid destinations
  assert.deepEqual(ladder720.audioChoices.map((a) => a.key), ["mp3", "mp3-320", "audio-original", "flac", "wav"]);
  assert.equal(buildWebsiteFormatSelection("mp3"), "audioMp3");
  assert.equal(buildWebsiteFormatSelection("mp3-320"), "audioMp3High");
  assert.equal(buildWebsiteFormatSelection("audio-original"), "audioOriginal");
  assert.equal(buildWebsiteFormatSelection("flac"), "audioFlac");
  assert.equal(buildWebsiteFormatSelection("wav"), "audioWav");

  assert.equal(resolveWebsiteContainerExtension(catalog720, "mp3"), "mp3");
  assert.equal(resolveWebsiteContainerExtension(catalog720, "mp3-320"), "mp3");
  assert.equal(resolveWebsiteContainerExtension(catalog720, "audio-original"), "m4a");
  assert.equal(resolveWebsiteContainerExtension(catalog720, "flac"), "flac");
  assert.equal(resolveWebsiteContainerExtension(catalog720, "wav"), "wav");

  for (const ext of ["mp4", "webm", "mp3", "m4a", "opus", "flac", "wav"]) {
    assert.equal(validateWebsiteDestinationPath(`C:\\Downloads\\sample.${ext}`, ext).ok, true);
  }
});

test("part 52b: overlay and app use custom Olive & Sand dropdowns with zero native <select> elements", async () => {
  const contentSrc = await readFile(new URL("../content.js", import.meta.url), "utf8");
  const appSrc = await readFile(new URL("../../src/App.tsx", import.meta.url), "utf8");
  const dialogSrc = await readFile(new URL("../../src/DownloadDialogs.tsx", import.meta.url), "utf8");
  const customSelectSrc = await readFile(new URL("../../src/CustomSelect.tsx", import.meta.url), "utf8");

  assert.equal(/<select[\s>]/i.test(contentSrc), false, "content.js must not render native <select>");
  assert.equal(/<select[\s>]/i.test(appSrc), false, "App.tsx must not render native <select>");
  assert.equal(/<select[\s>]/i.test(dialogSrc), false, "DownloadDialogs.tsx must not render native <select>");
  assert.match(contentSrc, /class="fn-dd quality"/);
  assert.match(contentSrc, /class="fn-dd format"/);
  assert.match(contentSrc, /role", "listbox"/);
  assert.match(contentSrc, /role", "option"/);
  assert.match(customSelectSrc, /role="listbox"/);
  assert.match(customSelectSrc, /role="option"/);
  assert.match(customSelectSrc, /aria-haspopup="listbox"/);
});

test("part 52c: quality ladder inserts non-standard source height (640p) in sorted order, preserves standard ladders (720p/2160p/240p)", async () => {
  const {
    buildWebsiteQualityLadder,
    buildWebsiteFormatSelection,
    resolveWebsiteContainerExtension,
    resolveWebsiteEstimatedFileSize,
  } = await import("../../src/websiteDownload.mjs");

  const sourcesSrc = await readFile(new URL("../video-sources.js", import.meta.url), "utf8");
  const ctx = {};
  new Script(sourcesSrc).runInNewContext(ctx);
  const { buildQualityChoices } = ctx;

  // 1. Source 640p -> [1080 greyed, 720 greyed, 640 enabled (Source), 480, 360, 240, 144]
  const ext640 = Array.from(buildQualityChoices(640)).filter((c) => c.group === "video");
  assert.deepEqual(ext640.map((c) => c.quality), ["1080", "720", "640", "480", "360", "240", "144"]);
  assert.deepEqual(ext640.map((c) => c.disabled), [true, true, false, false, false, false, false]);
  assert.equal(ext640[2].label, "Video — 640p (Source)");
  assert.equal(ext640[2].isSourceRung, true);

  const catalog640 = {
    title: "640p Reel",
    durationSeconds: 120,
    extractor: "facebook",
    bestAvailable: true,
    formats: [
      { formatId: "sd640", height: 640, hasVideo: true, hasAudio: false, videoCodec: "avc1", audioCodec: "none", container: "mp4", fileSize: 18_000_000, requiresSeparateAudio: true },
      { formatId: "aud", height: null, hasVideo: false, hasAudio: true, videoCodec: "none", audioCodec: "mp4a", container: "m4a", fileSize: 2_000_000, requiresSeparateAudio: false },
    ],
  };
  const ladder640 = buildWebsiteQualityLadder(catalog640);
  assert.deepEqual(ladder640.videoRungs.map((r) => r.height), [1080, 720, 640, 480, 360, 240, 144]);
  assert.deepEqual(ladder640.videoRungs.map((r) => r.disabled), [true, true, false, false, false, false, false]);
  assert.equal(ladder640.videoRungs[2].label, "640p (Source)");
  assert.equal(ladder640.videoRungs[2].isSourceRung, true);
  assert.equal(ladder640.videoRungs[2].downscaled, false);
  assert.equal(ladder640.videoRungs[2].estimatedBytes, 20_000_000);
  assert.equal(ladder640.videoRungs[3].height, 480);
  assert.equal(ladder640.videoRungs[3].downscaled, true);
  assert.deepEqual(buildWebsiteFormatSelection("640"), { targetHeight: 640 });
  assert.equal(resolveWebsiteContainerExtension(catalog640, "640"), "mp4");
  assert.equal(resolveWebsiteEstimatedFileSize(catalog640, "640"), 20_000_000);

  // 2. Source 720p -> standard ladder unchanged (no duplicate 720)
  const ext720 = Array.from(buildQualityChoices(720)).filter((c) => c.group === "video");
  assert.deepEqual(ext720.map((c) => c.quality), ["1080", "720", "480", "360", "240", "144"]);
  assert.deepEqual(ext720.map((c) => c.disabled), [true, false, false, false, false, false]);

  // 3. Source 2160p (4K) -> tops at 1080 (no 2160 rung)
  const ext4k = Array.from(buildQualityChoices(2160)).filter((c) => c.group === "video");
  assert.deepEqual(ext4k.map((c) => c.quality), ["1080", "720", "480", "360", "240", "144"]);
  assert.deepEqual(ext4k.map((c) => c.disabled), [false, false, false, false, false, false]);

  // 4. Source 240p -> 240 enabled, above greyed
  const ext240 = Array.from(buildQualityChoices(240)).filter((c) => c.group === "video");
  assert.deepEqual(ext240.map((c) => c.quality), ["1080", "720", "480", "360", "240", "144"]);
  assert.deepEqual(ext240.map((c) => c.disabled), [true, true, true, true, false, false]);
});

test("part 52d: File Info always preselects a valid rung, computes rung-specific size, and syncs destination extension without losing user edits", async () => {
  const {
    resolveDefaultWebsiteSelection,
    resolveWebsiteContainerExtension,
    resolveWebsiteEstimatedFileSize,
    replaceMediaPathExtension,
    validateWebsiteDestinationPath,
  } = await import("../../src/websiteDownload.mjs");

  // 4K split-only catalog (like Bz5BR-ysC9s)
  const catalog4k = {
    title: "Long 4K Video",
    durationSeconds: 3600,
    extractor: "youtube",
    bestAvailable: false,
    formats: [
      { formatId: "313", height: 2160, hasVideo: true, hasAudio: false, videoCodec: "vp9", audioCodec: "none", container: "webm", fileSize: 914_650_000, requiresSeparateAudio: true },
      { formatId: "137", height: 1080, hasVideo: true, hasAudio: false, videoCodec: "avc1", audioCodec: "none", container: "mp4", fileSize: 180_000_000, requiresSeparateAudio: true },
      { formatId: "135", height: 480, hasVideo: true, hasAudio: false, videoCodec: "avc1", audioCodec: "none", container: "mp4", fileSize: 45_000_000, requiresSeparateAudio: true },
      { formatId: "140", height: null, hasVideo: false, hasAudio: true, videoCodec: "none", audioCodec: "mp4a", container: "m4a", fileSize: 12_000_000, requiresSeparateAudio: false },
    ],
  };

  // No choice / "bestAvailable" -> preselects 1080 (never "bestAvailable" or unselected)
  const def4k = resolveDefaultWebsiteSelection(catalog4k, "bestAvailable");
  assert.equal(def4k, "1080");
  assert.equal(resolveWebsiteContainerExtension(catalog4k, def4k), "mp4");
  assert.equal(resolveWebsiteEstimatedFileSize(catalog4k, def4k), 192_000_000); // 1080p + audio, NOT 914 MB 4K!

  // Overlay-chosen 480p is preserved
  assert.equal(resolveDefaultWebsiteSelection(catalog4k, "480"), "480");
  assert.equal(resolveWebsiteEstimatedFileSize(catalog4k, "480"), 57_000_000);

  // 640p source with no choice -> preselects 640 (Source)
  const catalog640 = {
    title: "640p Clip",
    durationSeconds: 60,
    extractor: "facebook",
    bestAvailable: false,
    formats: [
      { formatId: "v640", height: 640, hasVideo: true, hasAudio: false, videoCodec: "avc1", audioCodec: "none", container: "mp4", fileSize: 15_000_000, requiresSeparateAudio: true },
      { formatId: "a140", height: null, hasVideo: false, hasAudio: true, videoCodec: "none", audioCodec: "mp4a", container: "m4a", fileSize: 1_500_000, requiresSeparateAudio: false },
    ],
  };
  assert.equal(resolveDefaultWebsiteSelection(catalog640, null), "640");
  assert.equal(resolveDefaultWebsiteSelection(catalog640, "1080"), "640"); // disabled 1080 falls back to highest enabled 640

  // Extension sync preserves custom folder + user-edited base name
  const customPath = "D:\\My Videos\\Custom Name.mp4";
  const mp3Path = replaceMediaPathExtension(customPath, "mp3");
  assert.equal(mp3Path, "D:\\My Videos\\Custom Name.mp3");
  assert.equal(validateWebsiteDestinationPath(mp3Path, "mp3").ok, true);

  const flacPath = replaceMediaPathExtension(mp3Path, "flac");
  assert.equal(flacPath, "D:\\My Videos\\Custom Name.flac");
  assert.equal(validateWebsiteDestinationPath(flacPath, "flac").ok, true);

  const backToMp4 = replaceMediaPathExtension(flacPath, "mp4");
  assert.equal(backToMp4, "D:\\My Videos\\Custom Name.mp4");
  assert.equal(validateWebsiteDestinationPath(backToMp4, "mp4").ok, true);
});

test("part 53: remembered quality preselection, always-ask override, and auto-sort subfolders", async () => {
  const {
    resolveDefaultWebsiteSelection,
    resolveAutoSortSubfolder,
    shouldShowAutoSortSuggestion,
  } = await import("../../src/websiteDownload.mjs");

  const catalog1080 = {
    title: "1080p Video",
    durationSeconds: 180,
    extractor: "youtube",
    bestAvailable: true,
    formats: [
      { formatId: "137", height: 1080, hasVideo: true, hasAudio: false, videoCodec: "avc1", audioCodec: "none", container: "mp4", fileSize: 80_000_000, requiresSeparateAudio: true },
      { formatId: "135", height: 480, hasVideo: true, hasAudio: false, videoCodec: "avc1", audioCodec: "none", container: "mp4", fileSize: 25_000_000, requiresSeparateAudio: true },
      { formatId: "140", height: null, hasVideo: false, hasAudio: true, videoCodec: "none", audioCodec: "mp4a", container: "m4a", fileSize: 4_000_000, requiresSeparateAudio: false },
    ],
  };
  const catalog640 = {
    title: "640p Clip",
    durationSeconds: 60,
    extractor: "facebook",
    bestAvailable: false,
    formats: [
      { formatId: "v640", height: 640, hasVideo: true, hasAudio: false, videoCodec: "avc1", audioCodec: "none", container: "mp4", fileSize: 15_000_000, requiresSeparateAudio: true },
      { formatId: "a140", height: null, hasVideo: false, hasAudio: true, videoCodec: "none", audioCodec: "mp4a", container: "m4a", fileSize: 1_500_000, requiresSeparateAudio: false },
    ],
  };

  // Remembered 480p -> next video preselects 480p
  assert.equal(resolveDefaultWebsiteSelection(catalog1080, null, "480"), "480");
  // Remembered FLAC -> preselects FLAC
  assert.equal(resolveDefaultWebsiteSelection(catalog1080, null, "flac"), "flac");
  // Remembered 1080p on 640p source -> falls back to 640p (Source)
  assert.equal(resolveDefaultWebsiteSelection(catalog640, null, "1080"), "640");
  // "always-ask" restores highest <=1080p preselection
  assert.equal(resolveDefaultWebsiteSelection(catalog1080, null, "always-ask"), "1080");
  assert.equal(resolveDefaultWebsiteSelection(catalog640, null, "always-ask"), "640");
  // Explicit overlay choice beats remembered quality
  assert.equal(resolveDefaultWebsiteSelection(catalog1080, "mp3", "480"), "mp3");

  // Auto-sort subfolder mapping
  assert.equal(resolveAutoSortSubfolder("movie.mp4", "video/mp4"), "Videos");
  assert.equal(resolveAutoSortSubfolder("clip.webm", null), "Videos");
  assert.equal(resolveAutoSortSubfolder("song.mp3", "audio/mpeg"), "Music");
  assert.equal(resolveAutoSortSubfolder("track.flac", null), "Music");
  assert.equal(resolveAutoSortSubfolder("raw.wav", null), "Music");
  assert.equal(resolveAutoSortSubfolder("orig.m4a", null), "Music");
  assert.equal(resolveAutoSortSubfolder("archive.zip", "application/zip"), null);
  assert.equal(resolveAutoSortSubfolder("report.pdf", "application/pdf"), null);

  // One-time auto-sort suggestion trigger rules
  assert.equal(shouldShowAutoSortSuggestion({ filename: "song.mp3", sortDownloadsIntoFolders: false, autoSortSuggestionShown: false }), true);
  assert.equal(shouldShowAutoSortSuggestion({ filename: "song.flac", sortDownloadsIntoFolders: false, autoSortSuggestionShown: false }), true);
  assert.equal(shouldShowAutoSortSuggestion({ filename: "song.wav", sortDownloadsIntoFolders: false, autoSortSuggestionShown: false }), true);
  assert.equal(shouldShowAutoSortSuggestion({ filename: "song.m4a", sortDownloadsIntoFolders: false, autoSortSuggestionShown: false }), true);
  // Video does not trigger, already-shown never triggers again, existing ON users never see it
  assert.equal(shouldShowAutoSortSuggestion({ filename: "video.mp4", sortDownloadsIntoFolders: false, autoSortSuggestionShown: false }), false);
  assert.equal(shouldShowAutoSortSuggestion({ filename: "song.mp3", sortDownloadsIntoFolders: false, autoSortSuggestionShown: true }), false);
  assert.equal(shouldShowAutoSortSuggestion({ filename: "song.mp3", sortDownloadsIntoFolders: true, autoSortSuggestionShown: false }), false);
});

test("Part 56: overlay hides under unrelated page UI (Messenger chat, modals, menus, clipping), closes open panel, and preserves Part 48 player-internal click reliability", async () => {
  const loc = {
    href: "https://www.facebook.com/watch/?v=dzFrags123",
    origin: "https://www.facebook.com",
    hostname: "www.facebook.com",
    pathname: "/watch/",
    search: "?v=dzFrags123",
  };
  const harness = await createContentScriptHarness([], { location: loc });

  const makeEl = (w, h, opts = {}) => {
    const el = {
      tagName: opts.tagName || "DIV",
      style: {},
      dataset: {},
      children: [],
      parentElement: opts.parentElement || null,
      isConnected: true,
      getAttribute: (name) => opts.attrs?.[name] ?? null,
      append(child) {
        child.parentElement = this;
        child.isConnected = true;
        this.children.push(child);
      },
      getBoundingClientRect: () => (
        typeof opts.rect === "function"
          ? opts.rect()
          : { left: opts.left ?? 40, top: opts.top ?? 120, right: (opts.left ?? 40) + w, bottom: (opts.top ?? 120) + h, width: w, height: h }
      ),
    };
    return el;
  };

  // Wire computed styles for clipping / fixed-position checks via elementsFromPoint harness
  const root = harness.document.documentElement;
  const appendToRoot = root.append;
  root.append = (child) => {
    const previousChildren = child.parentElement?.children;
    if (Array.isArray(previousChildren)) {
      const idx = previousChildren.indexOf(child);
      if (idx >= 0) previousChildren.splice(idx, 1);
    }
    child.parentElement = root;
    child.isConnected = true;
    appendToRoot(child);
  };

  let videoTop = 120;
  const feedClip = makeEl(720, 1200, { left: 20, top: 80 });
  const postArticle = makeEl(640, 760, { left: 40, top: 100, parentElement: feedClip, attrs: { role: "article" } });
  const playerOuter = makeEl(600, 360, {
    parentElement: postArticle,
    rect: () => ({ left: 40, top: videoTop, right: 640, bottom: videoTop + 360, width: 600, height: 360 }),
  });
  const innerContainer = makeEl(600, 360, {
    parentElement: playerOuter,
    rect: () => ({ left: 40, top: videoTop, right: 640, bottom: videoTop + 360, width: 600, height: 360 }),
  });
  const playerInternalOverlay = makeEl(600, 360, {
    parentElement: playerOuter,
    rect: () => ({ left: 40, top: videoTop, right: 640, bottom: videoTop + 360, width: 600, height: 360 }),
  });

  // Unrelated Messenger chat panel mounted outside the feed/post
  const messengerDock = makeEl(340, 460, {
    left: 500,
    top: 100,
    attrs: { role: "dialog" },
  });
  const messengerMessage = makeEl(300, 40, {
    left: 520,
    top: 140,
    parentElement: messengerDock,
  });

  const video = new harness.MockVideo({ paused: false });
  video.videoWidth = 1280;
  video.videoHeight = 720;
  video.getBoundingClientRect = () => ({ left: 40, top: videoTop, right: 640, bottom: videoTop + 360, width: 600, height: 360 });
  video.parentElement = innerContainer;
  video.currentSrc = "blob:https://www.facebook.com/dz-frags-video";
  video.src = video.currentSrc;
  harness.videos.push(video);

  // Case 1: Messenger chat is ALREADY open over the video's icon spot on first layout.
  // The icon MUST hide instead of promoting to viewportLayer above Messenger chat.
  let stackMode = "messenger";
  let host;
  harness.document.elementsFromPoint = () => {
    if (stackMode === "messenger") {
      return host && !host.hidden && host.parentElement === root
        ? [host, messengerMessage, messengerDock, playerInternalOverlay, video]
        : [messengerMessage, messengerDock, playerInternalOverlay, video];
    }
    if (stackMode === "player-intercepted") {
      return host && !host.hidden && host.parentElement === root
        ? [host, playerInternalOverlay, video]
        : [playerInternalOverlay, host, video].filter(Boolean);
    }
    // "video-clear"
    return host && !host.hidden ? [host, video] : [video];
  };

  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [video] }]);
  host = playerOuter.children[0];
  while (harness.animationFrames.length > 0) harness.animationFrames.shift()();

  assert.equal(host.hidden, true, "icon must hide when covered by Messenger chat");
  assert.notEqual(host.parentElement, root, "unrelated UI must NOT trigger Part 48 viewportLayer escape");

  // Scrolling while still covered by Messenger chat keeps icon hidden
  videoTop = 180;
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [] }]);
  while (harness.animationFrames.length > 0) harness.animationFrames.shift()();
  assert.equal(host.hidden, true, "icon must stay hidden while scrolling under Messenger chat");

  // Case 2: Messenger chat closes, and a player-internal overlay intercepts the icon spot.
  // Icon must reappear AND escape to viewportLayer (Part 48 click reliability preserved!).
  stackMode = "player-intercepted";
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [] }]);
  while (harness.animationFrames.length > 0) harness.animationFrames.shift()();
  assert.equal(host.hidden, false, "icon must reappear once uncovered by unrelated UI");
  assert.equal(host.parentElement, root, "player-internal interception must still promote to viewportLayer");
  assert.match(host.style.cssText, /position:fixed/);

  // Open the quality panel while uncovered
  const toggle = host._shadow.querySelector(".toggle");
  const panel = host._shadow.querySelector(".panel");
  panel.hidden = true;
  for (const fn of toggle.listeners.get("click") || []) {
    fn({ type: "click", preventDefault() {}, stopPropagation() {} });
  }
  assert.equal(panel.hidden, false, "clicking uncovered icon opens quality panel");

  // Case 3: Messenger chat re-opens over the viewportLayer icon while quality panel is open.
  // Even with viewportLayer=true, icon MUST hide and quality panel MUST close cleanly!
  stackMode = "messenger";
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [messengerDock] }]);
  while (harness.animationFrames.length > 0) harness.animationFrames.shift()();
  assert.equal(host.hidden, true, "viewportLayer icon must hide when Messenger chat covers its spot");
  assert.equal(panel.hidden, true, "open quality panel must close when video becomes covered");

  // Case 4: Uncovered again -> icon reappears; then video scrolls completely offscreen while panel is open -> panel closes cleanly
  stackMode = "video-clear";
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [] }]);
  while (harness.animationFrames.length > 0) harness.animationFrames.shift()();
  assert.equal(host.hidden, false, "icon reappears cleanly when Messenger chat closes");

  for (const fn of toggle.listeners.get("click") || []) {
    fn({ type: "click", preventDefault() {}, stopPropagation() {} });
  }
  assert.equal(panel.hidden, false, "panel opens again after uncover");

  videoTop = -500;
  harness.mutationObservers[0].callback([{ type: "childList", addedNodes: [] }]);
  while (harness.animationFrames.length > 0) harness.animationFrames.shift()();
  assert.equal(host.hidden, true, "icon hides when video scrolls offscreen");
  assert.equal(panel.hidden, true, "open quality panel closes when video scrolls away");
});

test("Part 56b: player-containment and ancestor-clipping helpers distinguish player chrome from fixed/modal/clipped page UI", async () => {
  const styleMap = new WeakMap();
  const baseContext = {
    Element: class {},
    HTMLVideoElement: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    document: {
      title: "Test",
      documentElement: { append() {}, dataset: {} },
      body: {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
      createElement: () => ({ dataset: {}, style: {}, attachShadow: () => ({ querySelector: () => null, querySelectorAll: () => [] }) }),
      querySelectorAll: () => [],
    },
    window: { addEventListener() {}, removeEventListener() {} },
    location: { href: "https://www.facebook.com/", origin: "https://www.facebook.com", hostname: "www.facebook.com", pathname: "/", search: "" },
    URL,
    atob,
    TextDecoder,
    queueMicrotask,
    innerHeight: 900,
    innerWidth: 1400,
    performance: { getEntriesByName: () => [], getEntriesByType: () => [], now: () => 0 },
    getComputedStyle: (el) => styleMap.get(el) || { display: "block", visibility: "visible", opacity: "1", position: "static", overflow: "visible" },
    requestAnimationFrame: () => {},
    chrome: {
      runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: () => Promise.resolve({ ok: true }) },
      storage: { local: { get: () => Promise.resolve({ settings: {} }) } },
    },
  };
  const vmCtx = createContext(baseContext);
  const [videoSources, gesture, content] = await Promise.all([
    readFile(new URL("../video-sources.js", import.meta.url), "utf8"),
    readFile(new URL("../download-gesture.js", import.meta.url), "utf8"),
    readFile(new URL("../content.js", import.meta.url), "utf8"),
  ]);
  new Script([videoSources, gesture, content].join("\n"), { filename: "content-scripts.js" }).runInContext(vmCtx);
  const { isPlayerInternalElement, isPointClippedByAncestors } = vmCtx.FluxNetOverlayPlacement;

  const makeNode = (rect, opts = {}) => {
    const node = {
      tagName: opts.tagName || "DIV",
      parentElement: opts.parentElement || null,
      getAttribute: (k) => opts.attrs?.[k] ?? null,
      getBoundingClientRect: () => rect,
    };
    if (opts.style) styleMap.set(node, { display: "block", visibility: "visible", opacity: "1", position: "static", overflow: "visible", ...opts.style });
    return node;
  };

  const videoRect = { left: 100, top: 100, right: 700, bottom: 460, width: 600, height: 360 };
  const clipContainer = makeNode({ left: 80, top: 150, right: 720, bottom: 500, width: 640, height: 350 }, {
    style: { overflowY: "hidden", overflowX: "visible" },
  });
  const reelCard = makeNode({ left: 100, top: 100, right: 700, bottom: 460, width: 600, height: 360 }, { parentElement: clipContainer });
  const playerWrapper = makeNode(videoRect, { parentElement: reelCard });
  const video = makeNode(videoRect, { tagName: "VIDEO", parentElement: playerWrapper });

  const playerChild = makeNode(videoRect, { parentElement: playerWrapper });
  const boundedSiblingChrome = makeNode(videoRect, { parentElement: reelCard });
  const boundedSiblingBtn = makeNode({ left: 660, top: 108, right: 692, bottom: 140, width: 32, height: 32 }, { parentElement: boundedSiblingChrome });
  const dropdownMenuInsidePlayer = makeNode({ left: 500, top: 120, right: 680, bottom: 320, width: 180, height: 200 }, {
    parentElement: playerWrapper,
    attrs: { role: "menu" },
  });
  const fixedNavbar = makeNode({ left: 0, top: 0, right: 1400, bottom: 56, width: 1400, height: 56 }, {
    style: { position: "fixed" },
    attrs: { role: "banner" },
  });
  const messengerPanel = makeNode({ left: 600, top: 100, right: 940, bottom: 600, width: 340, height: 500 }, {
    style: { position: "fixed" },
  });
  const messengerMsg = makeNode({ left: 620, top: 120, right: 900, bottom: 160, width: 280, height: 40 }, {
    parentElement: messengerPanel,
  });

  // Player-internal elements pass
  assert.equal(isPlayerInternalElement(video, video, videoRect, playerWrapper), true);
  assert.equal(isPlayerInternalElement(playerChild, video, videoRect, playerWrapper), true);
  assert.equal(isPlayerInternalElement(boundedSiblingBtn, video, videoRect, playerWrapper), true);

  // Unrelated page UI fails
  assert.equal(isPlayerInternalElement(dropdownMenuInsidePlayer, video, videoRect, playerWrapper), false);
  assert.equal(isPlayerInternalElement(fixedNavbar, video, videoRect, playerWrapper), false);
  assert.equal(isPlayerInternalElement(messengerMsg, video, videoRect, playerWrapper), false);
  assert.equal(isPlayerInternalElement(baseContext.document.body, video, videoRect, playerWrapper), false);
  assert.equal(isPlayerInternalElement(null, video, videoRect, playerWrapper), false);

  // Video inside a lightbox dialog: player child inside the SAME dialog is still allowed
  const lightboxDialog = makeNode({ left: 50, top: 50, right: 800, bottom: 520, width: 750, height: 470 }, {
    attrs: { role: "dialog", "aria-modal": "true" },
    style: { position: "fixed" },
  });
  const lightboxPlayer = makeNode(videoRect, { parentElement: lightboxDialog });
  const lightboxVideo = makeNode(videoRect, { tagName: "VIDEO", parentElement: lightboxPlayer });
  const lightboxOverlay = makeNode(videoRect, { parentElement: lightboxPlayer });
  assert.equal(isPlayerInternalElement(lightboxOverlay, lightboxVideo, videoRect, lightboxPlayer), true);

  // Ancestor overflow clipping check: clipContainer top is 150, so y=122 is clipped and y=200 is visible
  assert.equal(isPointClippedByAncestors(video, 678, 122), true, "point above overflow-y:hidden clip edge is clipped");
  assert.equal(isPointClippedByAncestors(video, 678, 200), false, "point inside overflow-y:hidden clip rect is visible");
});








