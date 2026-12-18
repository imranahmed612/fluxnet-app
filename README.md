# FluxNet

**A fast, IDM-like download manager for Windows. Download any video from any site — in the quality you want, or as MP3 audio.**

FluxNet sits quietly in your system tray. When a video plays in your browser, a small download button appears beside it. One click, pick your quality, done. No setup screens, no technical steps — everything it needs installs itself silently in the background.

<!-- Add screenshots here: main window, download dialog, browser popup -->

## Features

- **Universal detection** — works on any website, not just YouTube or Facebook. If a video plays in your browser, FluxNet can download it.
- **Full quality ladder** — 144p to 1080p, including downscaled options when the source is higher.
- **Audio extraction** — save any video as MP3, MP3 320, original audio, FLAC, or WAV.
- **IDM-style dialogs** — file info before download, live progress during, completion options after.
- **Fast starts** — downloads begin in about a second, with a single smooth progress bar.
- **Silent setup** — required tools download and verify themselves on first run. The user sees nothing technical.
- **Browser login support** — optionally use your browser session for videos behind a login. Cookies stay in memory only and are never stored or logged.
- **Smart defaults** — remembers your preferred quality, detects duplicate downloads, can auto-sort files into folders.
- **Tray live speed** — see current download speed and active count right from the system tray.
- **Auto-update** — new versions install themselves through the built-in updater.

## Download

Get the latest installer from the [Releases page](https://github.com/imranahmed612/fluxnet-app/releases).

1. Run the installer. If Windows SmartScreen appears, click **More info → Run anyway**.
2. Load the included Chrome extension: open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `fluxnet-extension` folder. Keep that folder where it is — moving or deleting it breaks the extension.
3. Play any video and click the FluxNet button beside it.

## Tech Stack

- **App:** Tauri 2, Rust, React 19, TypeScript, Vite, Tailwind CSS
- **Extension:** Chrome Manifest V3 with Native Messaging
- **Media engine:** yt-dlp + FFmpeg (pinned versions, hash-verified, auto-installed)
- **Releases:** GitHub Releases with signed Tauri updater

## Roadmap

- Clipboard link detection with one-click download toast
- Drag-and-drop and batch downloads
- Clip trimming and subtitle download

## License

MIT — free to use, modify, and share.

## Development

```powershell
npm.cmd install
npm.cmd run tauri dev
```

Frontend check: `npm.cmd run build`. Rust tests: `cargo test --manifest-path src-tauri/Cargo.toml`.
