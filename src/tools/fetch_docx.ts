import { readPositiveInt } from "../lib/attachment-download.js";
import { extractDocxText } from "../services/docx-extraction.js";
import { httpAttachmentReader } from "./attachment-reader.js";
import { createFetchDocxTool } from "./fetch_docx.tool.js";

/**
 * Application wiring for fetch_docx. This is the only place that combines
 * the portable tool with environment settings, the extraction adapter, and
 * the HTTP attachment reader.
 */
const fetchMaxBytes = readPositiveInt(
  "FETCH_FILE_MAX_BYTES",
  15 * 1024 * 1024,
);
const docxMaxBytes = readPositiveInt("DOCX_MAX_BYTES", 25 * 1024 * 1024);

export const fetchDocx = createFetchDocxTool(
  {
    attachments: httpAttachmentReader,
    extractDocx: extractDocxText,
  },
  {
    maxBytes: Math.min(docxMaxBytes, fetchMaxBytes),
    maxChars: readPositiveInt("DOCX_MAX_CHARS", 50_000),
    timeoutMs: readPositiveInt("FETCH_FILE_TIMEOUT_MS", 15_000),
    extractionTimeoutMs: readPositiveInt("DOCX_TIMEOUT_MS", 30_000),
  },
);
