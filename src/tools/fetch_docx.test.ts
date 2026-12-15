import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toJsonSchema } from "@langchain/core/utils/json_schema";

import {
  createFetchDocxTool,
  type FetchDocxInput,
  type FetchDocxSettings,
} from "./fetch_docx.tool.js";
import { DOCX_MIME_TYPE } from "./docx-format.js";
import { AttachmentError, DocxExtractionError } from "./ports.js";
import type {
  AttachmentReader,
  DocxExtractor,
  DownloadOptions,
} from "./ports.js";

const DOCX_ID = "0d0f9a3c-6a2f-4a5c-9d1e-2b8f3c7e5a10";
const IMAGE_ID = "11111111-1111-4111-8111-111111111111";
const ALLOWED_ORIGIN = "http://127.0.0.1:3000";

const DOCX_ATTACHMENT = {
  id: DOCX_ID,
  kind: "document" as const,
  filename: "report.docx",
  mimeType: DOCX_MIME_TYPE,
  size: 2048,
  url: `/api/files/${DOCX_ID}`,
  fetchUrl: `${ALLOWED_ORIGIN}/api/files/${DOCX_ID}`,
  createdAt: "2026-12-15T13:00:00.000Z",
};

const IMAGE_ATTACHMENT = {
  ...DOCX_ATTACHMENT,
  id: IMAGE_ID,
  kind: "image" as const,
  filename: "test.png",
  mimeType: "image/png" as const,
  url: `/api/files/${IMAGE_ID}`,
  fetchUrl: `${ALLOWED_ORIGIN}/api/files/${IMAGE_ID}`,
};

const DOCX_BYTES = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from("word/document.xml", "ascii"),
]);

type FetchDocxTool = ReturnType<typeof createFetchDocxTool>;

function referenceMessage(attachment: Record<string, unknown>) {
  return {
    content: [
      { type: "text", text: "Summarize the document." },
      {
        type: "text",
        text:
          `[[CHAT_ATTACHMENTS]]` +
          JSON.stringify({ attachments: [attachment], hint: "Use fetch_docx." }) +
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
  const buffer = options.buffer ?? DOCX_BYTES;
  const contentType = options.contentType ?? DOCX_MIME_TYPE;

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

function createFakeExtractor(options: { text?: string; error?: Error } = {}) {
  const extractDocx = vi.fn(async () => {
    if (options.error) {
      throw options.error;
    }
    return { text: options.text ?? "Quarterly report\nRevenue grew." };
  }) as unknown as DocxExtractor & ReturnType<typeof vi.fn>;

  return { extractDocx: extractDocx as DocxExtractor, mock: extractDocx };
}

function createTool(
  options: {
    reader?: AttachmentReader;
    extractDocx?: DocxExtractor;
    settings?: Partial<FetchDocxSettings>;
  } = {},
): FetchDocxTool {
  const reader = options.reader ?? createFakeReader().reader;
  const extractDocx = options.extractDocx ?? createFakeExtractor().extractDocx;

  return createFetchDocxTool({ attachments: reader, extractDocx }, options.settings);
}

function invoke(
  tool: FetchDocxTool,
  input: FetchDocxInput,
  messages: unknown[] = [],
) {
  return tool.invoke(input, { state: { messages } } as never);
}

describe("createFetchDocxTool", () => {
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

  it("reads a document by attachmentId", async () => {
    const { reader, resolve, download } = createFakeReader();
    const { extractDocx, mock } = createFakeExtractor();
    const tool = createTool({ reader, extractDocx });

    const result = await invoke(tool, { attachmentId: DOCX_ID }, [
      referenceMessage(DOCX_ATTACHMENT),
    ]);

    expect(result).toMatchObject({
      ok: true,
      kind: "document",
      filename: "report.docx",
      mimeType: DOCX_MIME_TYPE,
      bytes: DOCX_BYTES.length,
      chars: 30,
      totalChars: 30,
      truncated: false,
      text: "Quarterly report\nRevenue grew.",
    });
    expect(resolve).toHaveBeenCalledWith(DOCX_ATTACHMENT.fetchUrl, {
      toolName: "fetch_docx",
    });
    const options = download.mock.calls[0]?.[1] as DownloadOptions;
    expect(options.accept).toContain(DOCX_MIME_TYPE);
    expect(mock).toHaveBeenCalledWith(DOCX_BYTES, { timeoutMs: 30_000 });
  });

  it("reads a document by fetchUrl and by the url alias", async () => {
    const tool = createTool();

    await expect(
      invoke(tool, { fetchUrl: DOCX_ATTACHMENT.fetchUrl }),
    ).resolves.toMatchObject({ ok: true, kind: "document" });
    await expect(
      invoke(tool, { url: DOCX_ATTACHMENT.fetchUrl }),
    ).resolves.toMatchObject({ ok: true, kind: "document" });
  });

  it("returns ATTACHMENT_NOT_FOUND for a missing id", async () => {
    const { reader, download } = createFakeReader();
    const tool = createTool({ reader });

    const result = await invoke(tool, { attachmentId: DOCX_ID });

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
    const { reader } = createFakeReader({ contentType: "application/pdf" });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: DOCX_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNSUPPORTED_TYPE" },
    });
  });

  it("rejects a non-DOCX payload labeled as DOCX", async () => {
    const { extractDocx, mock } = createFakeExtractor();
    const { reader } = createFakeReader({
      buffer: Buffer.from("%PDF-1.7", "ascii"),
    });
    const tool = createTool({ reader, extractDocx });

    const result = await invoke(tool, {
      fetchUrl: DOCX_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNSUPPORTED_TYPE" },
    });
    expect(mock).not.toHaveBeenCalled();
  });

  it("maps extractor failures to stable error codes", async () => {
    const reader = createFakeReader().reader;
    const { extractDocx } = createFakeExtractor({
      error: new DocxExtractionError(
        "CORRUPTED",
        "The DOCX file is corrupt or is not a valid Word document.",
      ),
    });
    const tool = createTool({ reader, extractDocx });

    const result = await invoke(tool, {
      fetchUrl: DOCX_ATTACHMENT.fetchUrl,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "CORRUPTED" },
    });
  });

  it("returns TOO_LARGE before downloading when the reference is too large", async () => {
    const { reader, download } = createFakeReader();
    const tool = createTool({ reader, settings: { maxBytes: 2 } });

    const result = await invoke(tool, { attachmentId: DOCX_ID }, [
      referenceMessage(DOCX_ATTACHMENT),
    ]);

    expect(result).toMatchObject({
      ok: false,
      error: { code: "TOO_LARGE" },
    });
    expect(download).not.toHaveBeenCalled();
  });

  it("returns URL_NOT_ALLOWED for a foreign origin", async () => {
    const { reader } = createFakeReader({
      resolveError: new AttachmentError(
        "URL_NOT_ALLOWED",
        "Attachment URL is not allowed.",
      ),
    });
    const tool = createTool({ reader });

    const result = await invoke(tool, {
      fetchUrl: `http://evil.example/api/files/${DOCX_ID}`,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "URL_NOT_ALLOWED" },
    });
  });

  it("truncates long document text and reports the metadata", async () => {
    const { extractDocx } = createFakeExtractor({ text: "abcdefghij" });
    const tool = createTool({ extractDocx, settings: { maxChars: 4 } });

    const result = await invoke(tool, {
      fetchUrl: DOCX_ATTACHMENT.fetchUrl,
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
});
