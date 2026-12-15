import { describe, expect, it, vi } from "vitest";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import sharp from "sharp";

import { createFetchImageTool } from "./fetch_image.tool.js";
import type {
  AttachmentReader,
  DownloadOptions,
} from "./ports.js";

const FETCH_URL = "http://127.0.0.1:3000/api/files/0d0f9a3c-6a2f-4a5c-9d1e-2b8f3c7e5a10";

// A valid 1x1 PNG so the image preprocessing path runs without mocks.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function createFakeReader(options: {
  buffer?: Buffer;
  contentType?: string;
} = {}) {
  const buffer = options.buffer ?? PNG;
  const contentType = options.contentType ?? "image/png";

  const resolve = vi.fn((input: string) => new URL(input, FETCH_URL));
  const download = vi.fn(async (_url: URL, downloadOptions: DownloadOptions) => {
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

function createFakeVisionModel(content: unknown = "A small image.") {
  const invoke = vi.fn().mockResolvedValue({ content });
  return {
    invoke,
    model: { invoke } as unknown as BaseChatModel,
  };
}

describe("createFetchImageTool", () => {
  it("downloads the image, calls the vision model and returns text", async () => {
    const { reader, resolve, download } = createFakeReader();
    const vision = createFakeVisionModel();
    const tool = createFetchImageTool(
      { attachments: reader, getVisionModel: () => vision.model },
      { maxBytes: 1234, timeoutMs: 4321 },
    );

    const result = await tool.invoke({ fetchUrl: FETCH_URL, task: "Read the text." });

    expect(result).toBe("A small image.");
    expect(resolve).toHaveBeenCalledWith(FETCH_URL, { toolName: "fetch_image" });
    expect(download).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({
        toolName: "fetch_image",
        maxBytes: 1234,
        timeoutMs: 4321,
      }),
    );

    const messages = vision.invoke.mock.calls[0]?.[0] as Array<{
      content: unknown;
    }>;
    expect(JSON.stringify(messages)).toContain("Read the text.");
    expect(JSON.stringify(messages)).toContain("data:image/jpeg;base64,");
  });

  it("uses the configured default task when the model omits one", async () => {
    const { reader } = createFakeReader();
    const vision = createFakeVisionModel();
    const tool = createFetchImageTool(
      { attachments: reader, getVisionModel: () => vision.model },
      { defaultTask: "Describe the default." },
    );

    await tool.invoke({ url: FETCH_URL });

    expect(JSON.stringify(vision.invoke.mock.calls[0]?.[0])).toContain(
      "Describe the default.",
    );
  });

  it("rejects a missing fetchUrl", async () => {
    const { reader } = createFakeReader();
    const tool = createFetchImageTool({
      attachments: reader,
      getVisionModel: () => createFakeVisionModel().model,
    });

    await expect(tool.invoke({})).rejects.toThrow("fetchUrl is required.");
  });

  it("rejects a non-image content type", async () => {
    const { reader } = createFakeReader({ contentType: "application/pdf" });
    const tool = createFetchImageTool({
      attachments: reader,
      getVisionModel: () => createFakeVisionModel().model,
    });

    await expect(tool.invoke({ fetchUrl: FETCH_URL })).rejects.toThrow(
      "Unsupported attachment type.",
    );
  });

  it("rejects a buffer without image magic bytes", async () => {
    const { reader } = createFakeReader({ buffer: Buffer.from("not an image") });
    const tool = createFetchImageTool({
      attachments: reader,
      getVisionModel: () => createFakeVisionModel().model,
    });

    await expect(tool.invoke({ fetchUrl: FETCH_URL })).rejects.toThrow(
      "Unsupported image type.",
    );
  });

  it("accepts GIF and AVIF images", async () => {
    const source = sharp({
      create: {
        width: 2,
        height: 2,
        channels: 3,
        background: { r: 255, g: 0, b: 0 },
      },
    });

    const samples = [
      { buffer: await source.clone().gif().toBuffer(), contentType: "image/gif" },
      { buffer: await source.clone().avif().toBuffer(), contentType: "image/avif" },
    ];

    for (const sample of samples) {
      const { reader } = createFakeReader(sample);
      const vision = createFakeVisionModel();
      const tool = createFetchImageTool({
        attachments: reader,
        getVisionModel: () => vision.model,
      });

      await expect(tool.invoke({ fetchUrl: FETCH_URL })).resolves.toBe(
        "A small image.",
      );
      expect(JSON.stringify(vision.invoke.mock.calls[0]?.[0])).toContain(
        "data:image/jpeg;base64,",
      );
    }
  });

  it("rejects an MP4 box that is not AVIF", async () => {
    const buffer = Buffer.from([
      0x00, 0x00, 0x00, 0x20,
      0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d,
    ]);
    const { reader } = createFakeReader({ buffer, contentType: "image/avif" });
    const tool = createFetchImageTool({
      attachments: reader,
      getVisionModel: () => createFakeVisionModel().model,
    });

    await expect(tool.invoke({ fetchUrl: FETCH_URL })).rejects.toThrow(
      "Unsupported image type.",
    );
  });

  it("rejects an empty vision response", async () => {
    const { reader } = createFakeReader();
    const tool = createFetchImageTool({
      attachments: reader,
      getVisionModel: () => createFakeVisionModel("").model,
    });

    await expect(tool.invoke({ fetchUrl: FETCH_URL })).rejects.toThrow(
      "The vision model returned an empty response.",
    );
  });
});
