import { describe, expect, it } from "vitest";

import {
  decodeTextAttachment,
  normalizeTextMimeType,
  TextDecodeError,
  truncateText,
} from "./text-format.js";

describe("normalizeTextMimeType", () => {
  it("accepts every supported text-like MIME type", () => {
    expect(normalizeTextMimeType("text/plain")).toBe("text/plain");
    expect(normalizeTextMimeType("text/markdown")).toBe("text/markdown");
    expect(normalizeTextMimeType("text/csv")).toBe("text/csv");
    expect(normalizeTextMimeType("application/json")).toBe("application/json");
  });

  it("strips parameters and normalizes casing", () => {
    expect(normalizeTextMimeType("Text/Markdown; charset=utf-8")).toBe(
      "text/markdown",
    );
  });

  it("maps browser aliases", () => {
    expect(normalizeTextMimeType("text/x-markdown")).toBe("text/markdown");
    expect(normalizeTextMimeType("text/x-csv")).toBe("text/csv");
    expect(normalizeTextMimeType("application/x-json")).toBe("application/json");
  });

  it("returns null for unsupported types", () => {
    expect(normalizeTextMimeType("text/html")).toBeNull();
    expect(normalizeTextMimeType("application/pdf")).toBeNull();
    expect(normalizeTextMimeType("")).toBeNull();
  });
});

describe("decodeTextAttachment", () => {
  it("decodes valid UTF-8 text", () => {
    expect(
      decodeTextAttachment(Buffer.from("Hello, привет!", "utf8")),
    ).toBe("Hello, привет!");
  });

  it("strips a UTF-8 BOM", () => {
    const buffer = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("notes", "utf8"),
    ]);

    expect(decodeTextAttachment(buffer)).toBe("notes");
  });

  it("rejects invalid UTF-8", () => {
    expect(() => decodeTextAttachment(Buffer.from([0xff]))).toThrowError(
      TextDecodeError,
    );

    try {
      decodeTextAttachment(Buffer.from([0xff]));
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_ENCODING" });
    }
  });

  it("rejects NUL bytes", () => {
    try {
      decodeTextAttachment(Buffer.from("a\u0000b", "utf8"));
      throw new Error("Expected decodeTextAttachment to throw.");
    } catch (error) {
      expect(error).toBeInstanceOf(TextDecodeError);
      expect(error).toMatchObject({ code: "BINARY_CONTENT" });
    }
  });
});

describe("truncateText", () => {
  it("returns short text unchanged", () => {
    expect(truncateText("short text", 100)).toEqual({
      text: "short text",
      chars: 10,
      totalChars: 10,
      truncated: false,
    });
  });

  it("keeps text exactly at the limit", () => {
    expect(truncateText("12345", 5)).toEqual({
      text: "12345",
      chars: 5,
      totalChars: 5,
      truncated: false,
    });
  });

  it("truncates text above the limit and adds a marker", () => {
    const result = truncateText("abcdefghij", 4);

    expect(result.truncated).toBe(true);
    expect(result.chars).toBe(4);
    expect(result.totalChars).toBe(10);
    expect(result.text.startsWith("abcd")).toBe(true);
    expect(result.text).toContain(
      "[... truncated after 4 of 10 characters]",
    );
  });

  it("counts and slices by code point so emoji are not split", () => {
    const result = truncateText("a😀b", 2);

    expect(result.truncated).toBe(true);
    expect(result.chars).toBe(2);
    expect(result.totalChars).toBe(3);
    expect(result.text.startsWith("a😀")).toBe(true);
    expect(result.text).not.toContain("\uD83D\n");
  });

  it("handles a zero character limit", () => {
    const result = truncateText("abc", 0);

    expect(result.truncated).toBe(true);
    expect(result.chars).toBe(0);
    expect(result.totalChars).toBe(3);
    expect(result.text).toBe(
      "\n\n[... truncated after 0 of 3 characters]",
    );
  });
});
