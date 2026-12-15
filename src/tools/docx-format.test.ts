import { describe, expect, it } from "vitest";

import { DOCX_MIME_TYPE, isDocxBuffer } from "./docx-format.js";

const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function zipLike(entryName: string): Buffer {
  return Buffer.concat([ZIP_SIGNATURE, Buffer.from(entryName, "ascii")]);
}

describe("isDocxBuffer", () => {
  it("accepts a ZIP package with the main Word part entry", () => {
    expect(isDocxBuffer(zipLike("word/document.xml"))).toBe(true);
  });

  it("rejects a ZIP package without the main Word part entry", () => {
    expect(isDocxBuffer(zipLike("xl/workbook.xml"))).toBe(false);
    expect(isDocxBuffer(zipLike("readme.txt"))).toBe(false);
    expect(isDocxBuffer(Buffer.from(ZIP_SIGNATURE))).toBe(false);
  });

  it("rejects non-ZIP payloads", () => {
    expect(isDocxBuffer(Buffer.from("%PDF-1.7", "ascii"))).toBe(false);
    expect(isDocxBuffer(Buffer.from("PK", "ascii"))).toBe(false);
    expect(isDocxBuffer(Buffer.alloc(0))).toBe(false);
  });
});

describe("DOCX_MIME_TYPE", () => {
  it("is the OOXML Word document MIME type", () => {
    expect(DOCX_MIME_TYPE).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
  });
});
