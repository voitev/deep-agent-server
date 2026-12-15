import { AttachmentError } from "./ports.js";
import type { AudioFormat } from "./ports.js";

export type { AudioFormat };

export const AUDIO_FORMATS = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
} as const;

export type AudioMimeType = keyof typeof AUDIO_FORMATS;

export interface ResolvedAudioFormat {
  mimeType: AudioMimeType;
  format: AudioFormat;
}

export function normalizeContentType(contentType: string): string {
  return contentType.split(";")[0].trim().toLowerCase();
}

export function audioFormatFromContentType(contentType: string): AudioFormat | null {
  const normalized = normalizeContentType(contentType);
  if (!Object.prototype.hasOwnProperty.call(AUDIO_FORMATS, normalized)) {
    return null;
  }

  return AUDIO_FORMATS[normalized as AudioMimeType];
}

export function detectAudioFormat(buffer: Buffer): AudioFormat | null {
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return "webm";
  }

  if (buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "OggS") {
    return "ogg";
  }

  if (buffer.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp") {
    return "m4a";
  }

  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WAVE"
  ) {
    return "wav";
  }

  if (isMp3Header(buffer)) {
    return "mp3";
  }

  return null;
}

/**
 * MP3 detection: an ID3v2 tag, or an MPEG audio frame header. The frame sync
 * alone is too weak, so the version, layer, and bitrate fields are checked too.
 */
function isMp3Header(buffer: Buffer): boolean {
  if (buffer.length >= 10 && buffer.toString("ascii", 0, 3) === "ID3") {
    return true;
  }

  if (buffer.length < 4 || buffer[0] !== 0xff || (buffer[1] & 0xe0) !== 0xe0) {
    return false;
  }

  const version = (buffer[1] >> 3) & 0x03;
  const layer = (buffer[1] >> 1) & 0x03;
  const bitrate = (buffer[2] >> 4) & 0x0f;

  return (
    version !== 0x01 && layer !== 0x00 && bitrate !== 0x00 && bitrate !== 0x0f
  );
}

/**
 * Validate that the HTTP Content-Type and the file magic bytes agree.
 *
 * `audio/mp4` cannot be distinguished from a video MP4 by `ftyp` alone; the
 * chat UI already labels the attachment as audio and size limits bound the
 * risk.
 */
export function resolveAudioFormat(
  contentType: string,
  buffer: Buffer,
): ResolvedAudioFormat {
  const expected = audioFormatFromContentType(contentType);
  if (!expected) {
    throw new AttachmentError("UNSUPPORTED_CONTENT_TYPE", "Unsupported audio type.");
  }

  const detected = detectAudioFormat(buffer);
  if (!detected) {
    throw new AttachmentError("UNSUPPORTED_CONTENT_TYPE", "Unsupported audio type.");
  }

  if (detected !== expected) {
    throw new AttachmentError("UNSUPPORTED_CONTENT_TYPE", "Unsupported audio type.");
  }

  return {
    mimeType: normalizeContentType(contentType) as AudioMimeType,
    format: expected,
  };
}
