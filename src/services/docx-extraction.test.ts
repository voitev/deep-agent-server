import { afterEach, describe, expect, it, vi } from "vitest";

import {
  extractDocxText,
  type MammothLoader,
} from "./docx-extraction.js";
import { DocxExtractionError } from "../tools/ports.js";

const DOCX_BYTES = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from("word/document.xml", "ascii"),
]);

function fakeLoader(options: { value?: string; error?: Error; hang?: boolean } = {}) {
  const extractRawText = vi.fn(async () => {
    if (options.hang) {
      return new Promise<never>(() => undefined);
    }
    if (options.error) {
      throw options.error;
    }
    return { value: options.value ?? "Report heading\nBody text", messages: [] };
  });
  const loader = (async () => ({
    extractRawText,
  })) as unknown as MammothLoader;

  return { loader, extractRawText };
}

describe("extractDocxText", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("extracts raw text through the injected mammoth loader", async () => {
    const { loader, extractRawText } = fakeLoader();

    const result = await extractDocxText(DOCX_BYTES, {
      timeoutMs: 1_000,
      loadMammoth: loader,
    });

    expect(result).toEqual({ text: "Report heading\nBody text" });
    expect(extractRawText).toHaveBeenCalledWith({ buffer: DOCX_BYTES });
  });

  it("rejects a payload that is not a DOCX package without calling the loader", async () => {
    const { loader, extractRawText } = fakeLoader();

    await expect(
      extractDocxText(Buffer.from("%PDF-1.7", "ascii"), {
        timeoutMs: 1_000,
        loadMammoth: loader,
      }),
    ).rejects.toMatchObject({ code: "CORRUPTED" });
    expect(extractRawText).not.toHaveBeenCalled();
  });

  it("maps corrupt-package errors to CORRUPTED", async () => {
    const { loader } = fakeLoader({
      error: new Error("End of central directory: invalid ZIP archive"),
    });

    await expect(
      extractDocxText(DOCX_BYTES, { timeoutMs: 1_000, loadMammoth: loader }),
    ).rejects.toMatchObject({ code: "CORRUPTED" });
  });

  it("passes DocxExtractionError through unchanged", async () => {
    const { loader } = fakeLoader({
      error: new DocxExtractionError("TIMEOUT", "extractor timeout"),
    });

    await expect(
      extractDocxText(DOCX_BYTES, { timeoutMs: 1_000, loadMammoth: loader }),
    ).rejects.toMatchObject({ code: "TIMEOUT", message: "extractor timeout" });
  });

  it("maps unexpected errors to EXTRACTION_FAILED with a stable message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { loader } = fakeLoader({ error: new Error("boom at /secret/path") });

    await expect(
      extractDocxText(DOCX_BYTES, { timeoutMs: 1_000, loadMammoth: loader }),
    ).rejects.toMatchObject({
      code: "EXTRACTION_FAILED",
      message: "The DOCX document text could not be extracted.",
    });
  });

  it("times out when extraction does not finish", async () => {
    const { loader } = fakeLoader({ hang: true });

    await expect(
      extractDocxText(DOCX_BYTES, { timeoutMs: 10, loadMammoth: loader }),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
  });
});
