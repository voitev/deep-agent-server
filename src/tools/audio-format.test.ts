import { describe, expect, it } from "vitest";

import {
  audioFormatFromContentType,
  detectAudioFormat,
  normalizeContentType,
  resolveAudioFormat,
} from "./audio-format.js";

const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00]);
const OGG = Buffer.from("OggS0000", "ascii");
const MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x20,
  0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d,
]);
// RIFF container with a WAVE form type.
const WAV = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WAVE", "ascii"),
]);
// MPEG-1 Layer III frame header without an ID3 tag.
const MP3_FRAME = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
const MP3_ID3 = Buffer.concat([
  Buffer.from("ID3", "ascii"),
  Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
]);

describe("normalizeContentType", () => {
  it("strips parameters and lowercases the value", () => {
    expect(normalizeContentType("Audio/WebM; codecs=opus")).toBe("audio/webm");
  });
});

describe("audioFormatFromContentType", () => {
  it("maps supported MIME types", () => {
    expect(audioFormatFromContentType("audio/webm")).toBe("webm");
    expect(audioFormatFromContentType("audio/ogg")).toBe("ogg");
    expect(audioFormatFromContentType("audio/mp4")).toBe("m4a");
    expect(audioFormatFromContentType("audio/mpeg")).toBe("mp3");
    expect(audioFormatFromContentType("audio/wav")).toBe("wav");
  });

  it("returns null for unsupported MIME types", () => {
    expect(audioFormatFromContentType("application/octet-stream")).toBeNull();
    expect(audioFormatFromContentType("image/png")).toBeNull();
    expect(audioFormatFromContentType("audio/aac")).toBeNull();
  });
});

describe("detectAudioFormat", () => {
  it("detects WebM, Ogg, MP4, WAV, and MP3 magic bytes", () => {
    expect(detectAudioFormat(WEBM)).toBe("webm");
    expect(detectAudioFormat(OGG)).toBe("ogg");
    expect(detectAudioFormat(MP4)).toBe("m4a");
    expect(detectAudioFormat(WAV)).toBe("wav");
    expect(detectAudioFormat(MP3_FRAME)).toBe("mp3");
    expect(detectAudioFormat(MP3_ID3)).toBe("mp3");
  });

  it("returns null for non-audio payloads", () => {
    expect(detectAudioFormat(Buffer.from([0xff, 0xd8, 0xff]))).toBeNull();
    expect(detectAudioFormat(Buffer.from("%PDF-1.4", "ascii"))).toBeNull();
    expect(detectAudioFormat(Buffer.from("plain text", "ascii"))).toBeNull();
  });

  it("rejects a frame sync with reserved version or layer bits", () => {
    // 0xFFEB sets the version bits to the reserved value.
    expect(detectAudioFormat(Buffer.from([0xff, 0xeb, 0x90, 0x00]))).toBeNull();
    // 0xFFF9 sets the layer bits to the reserved value.
    expect(detectAudioFormat(Buffer.from([0xff, 0xf9, 0x90, 0x00]))).toBeNull();
  });
});

describe("resolveAudioFormat", () => {
  it("accepts matching Content-Type and magic bytes", () => {
    expect(resolveAudioFormat("audio/webm", WEBM)).toEqual({
      mimeType: "audio/webm",
      format: "webm",
    });
    expect(resolveAudioFormat("audio/ogg; codecs=opus", OGG)).toEqual({
      mimeType: "audio/ogg",
      format: "ogg",
    });
    expect(resolveAudioFormat("audio/mp4", MP4)).toEqual({
      mimeType: "audio/mp4",
      format: "m4a",
    });
    expect(resolveAudioFormat("audio/mpeg", MP3_FRAME)).toEqual({
      mimeType: "audio/mpeg",
      format: "mp3",
    });
    expect(resolveAudioFormat("audio/wav", WAV)).toEqual({
      mimeType: "audio/wav",
      format: "wav",
    });
  });

  it("rejects unsupported Content-Type values", () => {
    expect(() => resolveAudioFormat("application/pdf", WEBM)).toThrowError(
      expect.objectContaining({ code: "UNSUPPORTED_CONTENT_TYPE" }),
    );
  });

  it("rejects non-audio magic bytes", () => {
    expect(() =>
      resolveAudioFormat("audio/webm", Buffer.from("%PDF-1.4", "ascii")),
    ).toThrowError(expect.objectContaining({ code: "UNSUPPORTED_CONTENT_TYPE" }));
  });

  it("rejects a Content-Type and magic-byte mismatch", () => {
    expect(() => resolveAudioFormat("audio/webm", OGG)).toThrowError(
      expect.objectContaining({ code: "UNSUPPORTED_CONTENT_TYPE" }),
    );
    expect(() => resolveAudioFormat("audio/mpeg", WAV)).toThrowError(
      expect.objectContaining({ code: "UNSUPPORTED_CONTENT_TYPE" }),
    );
    expect(() => resolveAudioFormat("audio/wav", MP3_FRAME)).toThrowError(
      expect.objectContaining({ code: "UNSUPPORTED_CONTENT_TYPE" }),
    );
  });
});
