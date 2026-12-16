export type DiscoveredFormat = {
  formatId: string;
  resolution: string | null;
  height: number | null;
  fps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  container: string | null;
  fileSize: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
  requiresSeparateAudio: boolean;
};

export type VideoDiscovery = {
  title: string;
  durationSeconds: number | null;
  extractor: string;
  formats: DiscoveredFormat[];
  bestAvailable: boolean;
  anonymousFallback?: boolean;
};

export type FormatSelection =
  | "bestAvailable"
  | "audioMp3"
  | "audioMp3High"
  | "audioOriginal"
  | "audioFlac"
  | "audioWav"
  | { exact: string }
  | { targetHeight: number };

export type WebsiteMediaExtension = "mp4" | "webm" | "mp3" | "m4a" | "opus" | "flac" | "wav";

export type WebsiteQualityRung = {
  key: string;
  height: number;
  label: string;
  disabled: boolean;
  downscaled: boolean;
  isSourceRung: boolean;
  estimatedBytes: number | null;
};

export type WebsiteAudioChoice = {
  key: string;
  label: string;
  hint: string;
  extension: WebsiteMediaExtension;
  losslessNote: boolean;
  estimatedBytes: number | null;
};

export type WebsiteQualityLadder = {
  sourceMaxHeight: number | null;
  videoRungs: WebsiteQualityRung[];
  audioChoices: WebsiteAudioChoice[];
};

export const STANDARD_VIDEO_RUNGS: number[];
export const AUDIO_SOURCE_HONEST_NOTE: string;

export type WebsiteMediaInfo = {
  formatId: string;
  container: string;
  height?: number | null;
  preparing?: boolean;
};

export function validateWebsitePageUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string };

export function isMuxedWebsiteFormat(format: DiscoveredFormat): boolean;

export function buildWebsiteFormatSelection(selectionKey: string): FormatSelection;

export function resolveWebsiteContainerExtension(
  catalog: VideoDiscovery | null,
  selectionKey: string,
): WebsiteMediaExtension | null;

export function resolveWebsiteEstimatedFileSize(
  catalog: VideoDiscovery | null,
  selectionKey: string,
): number | null;

export function buildWebsiteQualityLadder(
  catalog: VideoDiscovery | null,
): WebsiteQualityLadder;

export function resolveDefaultWebsiteSelection(
  catalog: VideoDiscovery | null,
  requestedKey?: string | null,
  preferredQuality?: string | null,
): string;

export function resolveAutoSortSubfolder(
  filename: string,
  mimeType?: string | null,
): "Videos" | "Music" | null;

export function shouldShowAutoSortSuggestion(params: {
  filename: string;
  mimeType?: string | null;
  sortDownloadsIntoFolders?: boolean;
  autoSortSuggestionShown?: boolean;
}): boolean;

export function replaceMediaPathExtension(
  pathValue: string,
  nextExtension: string,
): string;

export function validateWebsiteDestinationPath(
  destination: string,
  expectedExtension: WebsiteMediaExtension | null,
): { ok: true; destination: string } | { ok: false; error: string };

export function formatDiscoveredFormatDetails(
  format: DiscoveredFormat,
  formatBytesFn: (bytes: number | null) => string,
): {
  container: string;
  resolution: string;
  fps: string;
  size: string;
  label: string;
};

export function formatWebsiteMediaBadge(
  websiteMedia: WebsiteMediaInfo | null | undefined,
): string | null;

export function canRetryDownloadDirectly(entry: {
  status: string;
  websiteMedia?: WebsiteMediaInfo | null;
}): boolean;

export function formatWebsiteDiscoveryError(
  rawError: string | null | undefined,
  browserLoginEnabled?: boolean,
  cookiePresence?: string | null,
): string;
