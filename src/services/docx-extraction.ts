import mammoth from "mammoth";

import { isDocxBuffer } from "../tools/docx-format.js";
import { DocxExtractionError } from "../tools/ports.js";
import type { DocxExtractOptions } from "../tools/ports.js";

export { DocxExtractionError };
export type { DocxExtractionErrorCode } from "../tools/ports.js";

type MammothModule = typeof mammoth;

export type MammothLoader = () => Promise<
  Pick<MammothModule, "extractRawText">
>;

export interface ExtractDocxTextOptions extends DocxExtractOptions {
  /** Injectable loader so tests do not need a real DOCX package. */
  loadMammoth?: MammothLoader;
}

const loadDefaultMammoth: MammothLoader = async () => mammoth;

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (timeoutMs <= 0) {
      reject(
        new DocxExtractionError(
          "TIMEOUT",
          "DOCX extraction timed out before it started.",
        ),
      );
      return;
    }

    const timer = setTimeout(() => {
      reject(
        new DocxExtractionError(
          "TIMEOUT",
          `DOCX extraction timed out after ${timeoutMs} ms.`,
        ),
      );
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function isCorruptError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /zip|xml|document\.xml|invalid|corrupt|central directory|premature end/i.test(
      error.message,
    )
  );
}

function mapExtractionError(error: unknown): DocxExtractionError {
  if (error instanceof DocxExtractionError) {
    return error;
  }
  if (isCorruptError(error)) {
    return new DocxExtractionError(
      "CORRUPTED",
      "The DOCX file is corrupt or is not a valid Word document.",
    );
  }

  // Parser errors can contain internal paths or library details. Keep them
  // server-side and return a stable message to the model.
  console.error("[docx-extraction] Unexpected extraction error", error);
  return new DocxExtractionError(
    "EXTRACTION_FAILED",
    "The DOCX document text could not be extracted.",
  );
}

/**
 * DOCX text extraction service. Mammoth converts the OOXML package to plain
 * text in memory: paragraph and heading text is preserved, while tables are
 * flattened to their cell text in reading order. The full text is returned;
 * applying the character cap is the caller's policy.
 */
export async function extractDocxText(
  buffer: Buffer,
  options: ExtractDocxTextOptions,
): Promise<{ text: string }> {
  if (!isDocxBuffer(buffer)) {
    throw new DocxExtractionError(
      "CORRUPTED",
      "The file is not a valid DOCX document.",
    );
  }

  const loadMammoth = options.loadMammoth ?? loadDefaultMammoth;

  try {
    const result = await withTimeout(
      (async () => {
        const mammothModule = await loadMammoth();
        return mammothModule.extractRawText({ buffer });
      })(),
      options.timeoutMs,
    );

    return { text: result.value };
  } catch (error) {
    throw mapExtractionError(error);
  }
}
