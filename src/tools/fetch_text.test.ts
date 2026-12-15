import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toJsonSchema } from "@langchain/core/utils/json_schema";

import {
  createFetchTextTool,
  type FetchTextInput,
  type FetchTextSettings,
} from "./fetch_text.tool.js";
import { AttachmentError } from "./ports.js";
import type { AttachmentReader, DownloadOptions } from "./ports.js";

const TEXT_ID = "0d0f9a3c-6a2f-4a5c-9d1e-2b8f3c7e5a10";
const IMAGE_ID = "11111111-1111-4111-8111-111111111111";
const ALLOWED_ORIGIN = "http://127.0.0.1:3000";

const TEXT_ATTACHMENT = {
  id: TEXT_ID,
  kind: "text" as const,
  filename: "notes.txt",
  mimeType: "text/plain" as const,
  size: 5,
  url: `/api/files/${TEXT_ID}`,
  fetchUrl: `${ALLOWED_ORIGIN}/api/files/${TEXT_ID}`,
  createdAt: "2026-12-01T13:00:00.000Z",
};

const IMAGE_ATTACHMENT = {
  ...TEXT_ATTACHMENT,
  id: IMAGE_ID,
  kind: "image" as const,
  filename: "test.png",
  mimeType: "image/png" as const,
  url: `/api/files/${IMAGE_ID}`,
  fetchUrl: `${ALLOWED_ORIGIN}/api/files/${IMAGE_ID}`,
};

const TEXT_BYTES = Buffer.from("hello", "utf8");

type FetchTextTool = ReturnType<typeof createFetchTextTool>;

function referenceMessage(attachment: Record<string, unknown>) {
  return {
    content: [
      { type: "text", text: "Summarize the file." },
      {
        type: "text",
        text:
          `[[CHAT_ATTACHMENTS]]` +
          JSON.stringify({ attachments: [attachment], hint: "Use fetch_text." }) +
          `[[/CHAT_ATTACHMENTS]]`,
      },
    ],
  };
}

function createFakeReader(
  options: {
    buffer?: Buffer;
    contentType?: string;
    resolveError?: Error;
    downloadError?: Error;
  } = {},
) {
  const buffer = options.buffer ?? TEXT_BYTES;
  const contentType = options.contentType ?? "text/plain";

  const resolve = vi.fn((input: string) => {
    if (options.resolveError) {
      throw options.resolveError;
    }
    return new URL(input, ALLOWED_ORIGIN);
  });

  const download = vi.fn(
    async (_url: URL, downloadOptions: DownloadOptions) => {
      if (options.downloadError) {
        throw options.downloadError;
      }
      downloadOptions.validateContentType?.(contentType);
      downloadOptions.validate(buffer, contentType);
      return { buffer, contentType };
    },
  );

  return {
    reader: { resolve, download } as AttachmentReader,
    resolve,
    download,
  };
}

function createTool(
  options: {
    reader?: AttachmentReader;
    settings?: Partial<FetchTextSettings>;
  } = {},
): FetchTextTool {
  const reader = options.reader ?? createFakeReader().reader;

  return createFetchTextTool({ attachments: reader }, options.settings);
}

function invoke(
  tool: FetchTextTool,
  input: FetchTextInput,
  messages: unknown[] = [],
) {
  return tool.invoke(input, { state: { messages } } as never);
}

describe("createFetchTextTool", () => {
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

  it("reads text by attachmentId", async () => {
    const { reader, resolve, download } = createFakeReader();
    const tool = createTool({ reader });

    const result = await invoke(tool, { attachmentId: TEXT_ID }, [
      referenceMessage(TEXT_ATTACHMENT),
    ]);

    expect(result).toMatchObject({
      ok: true,
      kind: "text",
      filename: "notes.txt",
      mimeType: "text/plain",
      bytes: TEXT_BYTES.length,
      chars: 5,
      totalChars: 5,
      truncated: false,
      text: "hello",
    });
    expect(resolve).toHaveBeenCalledWith(TEXT_ATTACHMENT.fetchUrl, {
      toolName: "fetch_text",
    });
    expect(download).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({
        accept: expect.stringContaining("text/plain"),
        maxBytes: 1024 * 1024,
      }),
    );
  });

  it("advertises every supported text-like type in the Accept header", async () => {
    const { reader, download } = createFakeReader();
    const tool = createTool({ reader });

    await invoke(tool, { fetchUrl: TEXT_ATTACHMENT.fetchUrl });

    const options = download.mock.calls[0]?.[1] as DownloadOptions;
    expect(options.accept.split(",")).toEqual(
      expect.arrayContaining([
        "text/plain",
        "text/markdown",
        "text/csv",
        "application/json",
      ]),
    );
  });

  it("reads markdown, csv, and json attachments", async () => {
    for (const sample of [
      { contentType: "text/markdown", mimeType: "text/markdown" },
      { contentType: "text/csv", mimeType: "text/csv" },
      { contentType: "application/json", mimeType: "application/json" },
    ] as const) {
      const { reader } = createFakeReader(sample);
      const tool = createTool({ reader });

      const result = await invoke(tool, {
        fetchUrl: TEXT_ATTACHMENT.fetchUrl,
      });

      expect(result).toMatchObject({
        ok: true,
        kind: "text",
        mimeType: sample.mimeType,
        text: "hello",
      });
    }
  });

  it("normalizes browser MIME aliases", async () => {
    for (const sample of [
      { contentType: "text/x-markdown", mimeType: "text/markdown" },
      { contentType: "text/x-csv; charset=utf-8", mimeType: "text/csv" },
      { contentType: "application/x-json", mimeType: "application/json" },
    ] as const) {
      const { reader } = createFakeReader(sample);
      const tool = createTool({ reader });

      const result = await invoke(tool, {
        fetchUrl: TEXT_ATTACHMENT.fetchUrl,
      });

      expect(result).toMatchObject({ ok: true, mimeType: sample.mimeType });
    }
  });

  it("rejects a binary payload labeled as markdown", async () => {
    const { reader } = createFakeReader({
      contentType: "text/markdown",
      buffer: Buffer.from("a\u0000b", "utf8"),
    });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: TEXT_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "INVALID_ENCODING" },
    });
  });

  it("reads text by fetchUrl without a reference block", async () => {
    const { reader } = createFakeReader();
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: TEXT_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({ ok: true, text: "hello" });
  });

  it("accepts the url alias", async () => {
    const { reader } = createFakeReader();
    const tool = createTool({ reader });

    const result = await invoke(tool, { url: TEXT_ATTACHMENT.fetchUrl });

    expect(result).toMatchObject({ ok: true, text: "hello" });
  });

  it("returns ATTACHMENT_NOT_FOUND for a missing id", async () => {
    const { reader, download } = createFakeReader();
    const tool = createTool({ reader });

    const result = await invoke(tool, { attachmentId: TEXT_ID });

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
    const { reader } = createFakeReader({ contentType: "text/html" });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: TEXT_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNSUPPORTED_TYPE" },
    });
  });

  it("returns TOO_LARGE before downloading when the reference is too large", async () => {
    const { reader, download } = createFakeReader();
    const tool = createTool({ reader, settings: { maxBytes: 2 } });

    const result = await invoke(tool, { attachmentId: TEXT_ID }, [
      referenceMessage(TEXT_ATTACHMENT),
    ]);

    expect(result).toMatchObject({
      ok: false,
      error: { code: "TOO_LARGE" },
    });
    expect(download).not.toHaveBeenCalled();
  });

  it("returns TOO_LARGE when the downloader rejects the size", async () => {
    const { reader } = createFakeReader({
      downloadError: new AttachmentError(
        "TOO_LARGE",
        "Attachment is too large.",
      ),
    });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: TEXT_ATTACHMENT.fetchUrl,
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
      fetchUrl: TEXT_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "DOWNLOAD_FAILED" },
    });
  });

  it("maps NOT_FOUND and TIMEOUT from the downloader", async () => {
    for (const code of ["NOT_FOUND", "TIMEOUT"] as const) {
      const { reader } = createFakeReader({
        downloadError: new AttachmentError(code, code),
      });
      const tool = createTool({ reader });

      const result = await invoke(tool, {
        fetchUrl: TEXT_ATTACHMENT.fetchUrl,
      });

      expect(result).toMatchObject({ ok: false, error: { code } });
    }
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
      fetchUrl: `http://evil.example/api/files/${TEXT_ID}`,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "URL_NOT_ALLOWED" },
    });
    expect(download).not.toHaveBeenCalled();
  });

  it("returns INVALID_ENCODING for non-UTF-8 content", async () => {
    const { reader } = createFakeReader({ buffer: Buffer.from([0xff]) });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: TEXT_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "INVALID_ENCODING" },
    });
  });

  it("returns INVALID_ENCODING for NUL bytes", async () => {
    const { reader } = createFakeReader({
      buffer: Buffer.from("a\u0000b", "utf8"),
    });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: TEXT_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "INVALID_ENCODING" },
    });
  });

  it("truncates long text and reports the metadata", async () => {
    const { reader } = createFakeReader({
      buffer: Buffer.from("abcdefghij", "utf8"),
    });
    const tool = createTool({ reader, settings: { maxChars: 4 } });

    const result = await invoke(tool, {
      fetchUrl: TEXT_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: true,
      chars: 4,
      totalChars: 10,
      truncated: true,
    });
    expect((result as { text: string }).text).toContain(
      "[... truncated after 4 of 10 characters]",
    );
  });

  it("returns INTERNAL_ERROR for unexpected failures", async () => {
    const { reader } = createFakeReader({
      downloadError: new Error("boom"),
    });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: TEXT_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "INTERNAL_ERROR" },
    });
  });
});
