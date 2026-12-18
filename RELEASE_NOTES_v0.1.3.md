# FluxNet v0.1.3 Release Notes

**Release date:** 2026-11-28  
**Version:** `0.1.3`  
**Platform:** Windows x86_64 (`FluxNet_0.1.3_x64-setup.exe`)

## Highlights

### Security & Process Hardening
- **Idle / stall timeout (`60s`) + socket timeout (`30s`)**: Stalled `yt-dlp` and `ffmpeg` processes that produce neither output nor staged-file byte growth are terminated cleanly via the Windows Job Object instead of holding a download slot for 45 minutes.
- **Resume SHA-256 re-verification**: Resuming a paused website download now re-verifies the pinned `yt-dlp` executable's SHA-256 before spawning and fails closed if tampered.
- **Release dev-path gating**: Development/PoC `experiments/` paths and `FLUXNET_*_EXE` overrides are restricted to `#[cfg(any(test, debug_assertions))]`; release builds only search trusted app/resource directories.
- **Bounded retries & hardened format IDs**: `yt-dlp` runs with `--retries 0 --fragment-retries 0` (leaving retry policy under `DownloadManager`) and rejects option-like format IDs starting with `'-'`.
- **Recursive `1 GiB` aggregate disk cap**: Supervised media jobs now enforce the `1 GiB` cap across the combined stage + runtime directory tree.

### Media Engine — LGPL FFmpeg 9.0.2 & Split DASH Merge
- **Verified LGPL FFmpeg 9.0.2 adapter**: Added a pinned adapter for BtbN LGPL `ffmpeg.exe` + `ffprobe.exe` (`n9.0.2-982-g836df4e858-win64-lgpl-9.0`) with SHA-256 verification before every spawn, local-only `-protocol_whitelist file`, `-nostdin`, `-threads 4`, `-c copy`, Job Object kill-on-close, pipe caps, and wall/idle timeouts.
- **Split video + audio merge + DASH fallback**: Muxed formats remain preferred; when a page exposes only split video+audio streams (such as DASH), FluxNet downloads both streams via `yt-dlp`, merges them with verified LGPL `ffmpeg.exe`, validates the output with `ffprobe` (`1` video + `1` audio + `duration > 0`) plus full decode (`ffmpeg -v error -i <out> -f null -`), commits atomically, and cleans up all staged files on failure.
- **Split-only discovery support**: `discover_website_media` now retains valid split video+audio streams when no muxed format is available.

### Direct Download Reliability Fixes
- **0-byte partial resume**: Resuming a direct download paused at `0` bytes safely removes the empty `.fluxnet-part` instead of failing with `os error 80`.
- **Sequential cancel cleanup**: Cancelling a non-Range sequential direct download now deletes `.fluxnet-part` and frees the concurrency slot immediately.

### User-Provided Production Media Tools
- **Trusted tools directory**: Release builds check `%APPDATA%\com.administrator.fluxnet\tools\` for user-provided pinned `yt-dlp.exe`, `ffmpeg.exe`, and `ffprobe.exe` binaries (not bundled in the installer).
- **Settings -> Tools UI**: Added Browse + Verify controls for `yt-dlp`, `ffmpeg`, and `ffprobe` that verify exact file size and SHA-256 before atomically installing into the trusted tools directory.
- **Actionable missing-tool guidance**: Missing or unverified tools fail closed with the exact tool name, official download URL, and expected SHA-256:
  - `yt-dlp 2026.10.26`: `https://github.com/yt-dlp/yt-dlp/releases/tag/2026.10.26` (`SHA-256: F5389D3698ECDE4EF06F4E6B1CE0294FE9AC1396228C8990B8D3416D6D177A7D`)
  - `BtbN LGPL FFmpeg 9.0.2`: `https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-27-12-42/ffmpeg-n9.0.2-982-g836df4e858-win64-lgpl-9.0.zip`
    - `ffmpeg.exe` `SHA-256: 113100D755A0AFDBA73A45722047B1AFBDF8500EA64FB556F6E9AD3AD5B154F5`
    - `ffprobe.exe` `SHA-256: D8E59E55129460F77A1DC9C40B5BA90846558FB35DABE21B96A2C1F0FE78C360`
