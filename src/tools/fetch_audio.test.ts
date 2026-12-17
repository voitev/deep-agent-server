import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toJsonSchema } from "@langchain/core/utils/json_schema";

import {
  createFetchAudioTool,
  type FetchAudioInput,
} from "./fetch_audio.tool.js";
import { AttachmentError, TranscriptionError } from "./ports.js";
import type {
  AttachmentReader,
  DownloadOptions,
  TranscribeAudioResult,
  Transcriber,
} from "./ports.js";

const AUDIO_ID = "0d0f9a3c-6a2f-4a5c-9d1e-2b8f3c7e5a10";
const IMAGE_ID = "11111111-1111-4111-8111-111111111111";
const ALLOWED_ORIGIN = "http://127.0.0.1:3000";

const AUDIO_ATTACHMENT = {
  id: AUDIO_ID,
  kind: "audio" as const,
  filename: "voice-message.webm",
  mimeType: "audio/webm" as const,
  size: 4,
  url: `/api/files/${AUDIO_ID}`,
  fetchUrl: `${ALLOWED_ORIGIN}/api/files/${AUDIO_ID}`,
  createdAt: "2026-12-01T13:00:00.000Z",
};

const IMAGE_ATTACHMENT = {
  ...AUDIO_ATTACHMENT,
  id: IMAGE_ID,
  kind: "image" as const,
  filename: "test.png",
  mimeType: "image/png" as const,
  url: `/api/files/${IMAGE_ID}`,
  fetchUrl: `${ALLOWED_ORIGIN}/api/files/${IMAGE_ID}`,
};

const WEBM_BYTES = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const MP3_BYTES = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
const WAV_BYTES = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WAVE", "ascii"),
]);

type FetchAudioTool = ReturnType<typeof createFetchAudioTool>;

function referenceMessage(attachment: Record<string, unknown>) {
  return {
    content: [
      { type: "text", text: "What did I say?" },
      {
        type: "text",
        text:
          `[[CHAT_ATTACHMENTS]]` +
          JSON.stringify({ attachments: [attachment], hint: "Use fetch_audio." }) +
          `[[/CHAT_ATTACHMENTS]]`,
      },
    ],
  };
}

function createFakeReader(options: {
  buffer?: Buffer;
  contentType?: string;
  resolveError?: Error;
  downloadError?: Error;
} = {}) {
  const buffer = options.buffer ?? WEBM_BYTES;
  const contentType = options.contentType ?? "audio/webm";

  const resolve = vi.fn((input: string) => {
    if (options.resolveError) {
      throw options.resolveError;
    }
    return new URL(input, ALLOWED_ORIGIN);
  });

  const download = vi.fn(async (_url: URL, downloadOptions: DownloadOptions) => {
    if (options.downloadError) {
      throw options.downloadError;
    }
    downloadOptions.validateContentType?.(contentType);
    downloadOptions.validate(buffer, contentType);
    return { buffer, contentType };
  });

  return {
    reader: { resolve, download } as AttachmentReader,
    resolve,
    download,
  };
}

function createFakeTranscriber(
  result: TranscribeAudioResult = {
    text: "hello from audio",
    model: "test/model",
  },
) {
  const transcribe = vi.fn(async () => result);
  return {
    transcriber: transcribe as unknown as Transcriber,
    transcribe,
  };
}

function createTool(options: {
  reader?: AttachmentReader;
  transcriber?: Transcriber;
} = {}): FetchAudioTool {
  const reader = options.reader ?? createFakeReader().reader;
  const transcriber =
    options.transcriber ?? createFakeTranscriber().transcriber;

  return createFetchAudioTool({
    attachments: reader,
    transcribe: transcriber,
  });
}

function invoke(
  tool: FetchAudioTool,
  input: FetchAudioInput,
  messages: unknown[] = [],
) {
  return tool.invoke(input, { state: { messages } } as never);
}

describe("createFetchAudioTool", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exposes a JSON schema that can be bound to a model", () => {
    const schema = toJsonSchema(createTool().schema);

    expect(schema).toMatchObject({ type: "object" });
  });

  it("transcribes by attachmentId", async () => {
    const { reader, resolve } = createFakeReader();
    const { transcriber, transcribe } = createFakeTranscriber();
    const tool = createTool({ reader, transcriber });

    const result = await invoke(tool, { attachmentId: AUDIO_ID }, [
      referenceMessage(AUDIO_ATTACHMENT),
    ]);

    expect(result).toMatchObject({
      ok: true,
      kind: "audio",
      text: "hello from audio",
      mimeType: "audio/webm",
      format: "webm",
      bytes: WEBM_BYTES.length,
      model: "test/model",
    });
    expect(resolve).toHaveBeenCalledWith(
      AUDIO_ATTACHMENT.fetchUrl,
      { toolName: "fetch_audio" },
    );
    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ format: "webm" }),
      expect.anything(),
    );
  });

  it("transcribes by fetchUrl without a reference block", async () => {
    const { reader } = createFakeReader();
    const { transcriber } = createFakeTranscriber();
    const tool = createTool({ reader, transcriber });

    const result = await invoke(tool, {
      fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({ ok: true, text: "hello from audio" });
  });

  it("transcribes MP3 and WAV audio", async () => {
    for (const sample of [
      { buffer: MP3_BYTES, contentType: "audio/mpeg", format: "mp3" },
      { buffer: WAV_BYTES, contentType: "audio/wav", format: "wav" },
    ] as const) {
      const { reader } = createFakeReader(sample);
      const { transcriber } = createFakeTranscriber();
      const tool = createTool({ reader, transcriber });

      const result = await invoke(tool, {
        fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
      });

      expect(result).toMatchObject({
        ok: true,
        mimeType: sample.contentType,
        format: sample.format,
        bytes: sample.buffer.length,
      });
    }
  });

  it("advertises every supported audio type in the Accept header", async () => {
    const { reader, download } = createFakeReader();
    const tool = createTool({ reader });

    await invoke(tool, { fetchUrl: AUDIO_ATTACHMENT.fetchUrl });

    const options = download.mock.calls[0]?.[1] as DownloadOptions;
    expect(options.accept.split(",")).toEqual(
      expect.arrayContaining([
        "audio/webm",
        "audio/ogg",
        "audio/mp4",
        "audio/mpeg",
        "audio/wav",
      ]),
    );
  });

  it("rejects AAC, which is not supported", async () => {
    const { reader } = createFakeReader({
      buffer: Buffer.from([0xff, 0xf1, 0x50, 0x80]),
      contentType: "audio/aac",
    });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNSUPPORTED_TYPE" },
    });
  });

  it("forwards language and prompt", async () => {
    const { reader } = createFakeReader();
    const { transcriber, transcribe } = createFakeTranscriber();
    const tool = createTool({ reader, transcriber });

    await invoke(
      tool,
      { attachmentId: AUDIO_ID, language: "ro", prompt: "colors" },
      [referenceMessage(AUDIO_ATTACHMENT)],
    );

    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ language: "ro", prompt: "colors" }),
      expect.anything(),
    );
  });

  it("returns ATTACHMENT_NOT_FOUND for a missing id", async () => {
    const { reader, download } = createFakeReader();
    const tool = createTool({ reader });

    const result = await invoke(tool, { attachmentId: AUDIO_ID });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "ATTACHMENT_NOT_FOUND" },
    });
    expect(download).not.toHaveBeenCalled();
  });

  it("rejects an image attachment", async () => {
    const { reader, download } = createFakeReader();
    const tool = createTool({ reader });

    const result = await invoke(tool, { attachmentId: IMAGE_ID }, [
      referenceMessage(IMAGE_ATTACHMENT),
    ]);

    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNSUPPORTED_TYPE" },
    });
    expect(download).not.toHaveBeenCalled();
  });

  it("rejects unsupported content types", async () => {
    const { reader } = createFakeReader({
      buffer: Buffer.from("%PDF-1.4"),
      contentType: "application/pdf",
    });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNSUPPORTED_TYPE" },
    });
  });

  it("rejects buffers without audio magic bytes", async () => {
    const { reader } = createFakeReader({ buffer: Buffer.from("%PDF-1.4") });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNSUPPORTED_TYPE" },
    });
  });

  it("returns TOO_LARGE when the downloader rejects the size", async () => {
    const { reader } = createFakeReader({
      downloadError: new AttachmentError("TOO_LARGE", "Attachment is too large."),
    });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "TOO_LARGE" },
    });
  });

  it("returns DOWNLOAD_FAILED when the file cannot be fetched", async () => {
    const { reader } = createFakeReader({
      downloadError: new AttachmentError(
        "DOWNLOAD_FAILED",
        "Attachment could not be downloaded.",
      ),
    });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "DOWNLOAD_FAILED" },
    });
  });

  it("returns URL_NOT_ALLOWED for a foreign origin", async () => {
    const { reader, download } = createFakeReader({
      resolveError: new AttachmentError(
        "URL_NOT_ALLOWED",
        "Attachment URL is not allowed.",
      ),
    });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: `http://evil.example/api/files/${AUDIO_ID}`,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "URL_NOT_ALLOWED" },
    });
    expect(download).not.toHaveBeenCalled();
  });

  it("maps provider failures to PROVIDER_ERROR", async () => {
    const { reader } = createFakeReader();
    const transcribe = vi.fn().mockRejectedValue(
      new TranscriptionError("PROVIDER_ERROR", "provider down"),
    );
    const tool = createTool({
      reader,
      transcriber: transcribe as unknown as Transcriber,
    });

    const result = await invoke(tool, {
      fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "PROVIDER_ERROR", message: "provider down" },
    });
  });

  it("maps configuration failures to CONFIG_ERROR", async () => {
    const { reader } = createFakeReader();
    const transcribe = vi.fn().mockRejectedValue(
      new TranscriptionError(
        "CONFIG_ERROR",
        "AUDIO_TRANSCRIPTION_MODEL is not configured.",
      ),
    );
    const tool = createTool({
      reader,
      transcriber: transcribe as unknown as Transcriber,
    });

    const result = await invoke(tool, {
      fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "CONFIG_ERROR" },
    });
  });

  it("maps empty transcripts to EMPTY_TRANSCRIPT", async () => {
    const { reader } = createFakeReader();
    const transcribe = vi.fn().mockRejectedValue(
      new TranscriptionError("EMPTY_TRANSCRIPT", "empty"),
    );
    const tool = createTool({
      reader,
      transcriber: transcribe as unknown as Transcriber,
    });

    const result = await invoke(tool, {
      fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "EMPTY_TRANSCRIPT" },
    });
  });

  it("returns INTERNAL_ERROR for unexpected failures", async () => {
    const { reader } = createFakeReader();
    const transcribe = vi.fn().mockRejectedValue(new Error("boom"));
    const tool = createTool({
      reader,
      transcriber: transcribe as unknown as Transcriber,
    });

    const result = await invoke(tool, {
      fetchUrl: AUDIO_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "INTERNAL_ERROR" },
    });
  });
});
