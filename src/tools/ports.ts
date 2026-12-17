import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

export type AttachmentErrorCode =
  | "INVALID_URL"
  | "URL_NOT_ALLOWED"
  | "ATTACHMENT_NOT_FOUND"
  | "DOWNLOAD_FAILED"
  | "NOT_FOUND"
  | "TOO_LARGE"
  | "TIMEOUT"
  | "UNSUPPORTED_CONTENT_TYPE";

/**
 * Shared error contract between portable attachment tools and attachment
 * adapters. Adapters may add their own errors, but authorization and download
 * failures that a tool can react to should use this type.
 */
export class AttachmentError extends Error {
  constructor(
    public readonly code: AttachmentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AttachmentError";
  }
}

export interface DownloadedAttachment {
  buffer: Buffer;
  contentType: string;
}

export interface DownloadOptions {
  toolName: string;
  accept: string;
  maxBytes: number;
  timeoutMs: number;
  validateContentType?: (contentType: string) => void;
  validate: (buffer: Buffer, contentType: string) => void;
}

/**
 * Port for reading chat attachments. The HTTP implementation lives in
 * src/tools/attachment-reader.ts; other storage backends can implement the same
 * port without changing the tools.
 */
export interface AttachmentReader {
  resolve(input: string, context: { toolName: string }): URL;
  download(url: URL, options: DownloadOptions): Promise<DownloadedAttachment>;
}

/**
 * Lazily resolves the vision model. Keeping this as a factory preserves
 * configuration errors until the tool is actually invoked and lets the
 * application swap providers without touching tool code.
 */
export type VisionModelFactory = (runtime?: unknown) => BaseChatModel;

export type AudioFormat = "webm" | "ogg" | "m4a" | "mp3" | "wav";

export type TranscriptionErrorCode =
  | "CONFIG_ERROR"
  | "TOO_LARGE"
  | "PROVIDER_ERROR"
  | "TIMEOUT"
  | "EMPTY_TRANSCRIPT";

/**
 * Shared error contract between the audio tool and transcription adapters.
 * Adapters throw this type so the tool can map provider failures to stable
 * tool error codes.
 */
export class TranscriptionError extends Error {
  constructor(
    public readonly code: TranscriptionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TranscriptionError";
  }
}

export interface TranscribeAudioInput {
  audio: Buffer;
  format: AudioFormat;
  language?: string;
  prompt?: string;
}

export interface TranscribeAudioResult {
  text: string;
  language?: string;
  durationSeconds?: number;
  model: string;
  usage?: {
    seconds?: number;
    cost?: number;
    totalTokens?: number;
  };
}

/**
 * Port for speech-to-text providers. The OpenRouter implementation lives in
 * src/services/transcription.ts and is injected by the composition root.
 */
export type Transcriber = (
  input: TranscribeAudioInput,
  runtime?: unknown,
) => Promise<TranscribeAudioResult>;

export type PdfPageStatus = "text" | "empty" | "needs_vision";

export interface PdfPageResult {
  /** 1-based page number. */
  page: number;
  method: "text" | "none";
  status: PdfPageStatus;
  text: string;
  chars: number;
  /** True when the page was cut by the character budget. */
  truncated: boolean;
  /** Share of the page covered by images, from 0 to 1. */
  imageCoverage: number;
  invisibleTextLength: number;
}

export interface PdfExtractionSummary {
  totalPages: number;
  selectedPages: number;
  textPages: number;
  emptyPages: number;
  needsVisionPages: number;
  truncatedPages: number;
  extractedChars: number;
  maxChars: number;
  truncated: boolean;
  /** True when the request selected more pages than the per-request limit. */
  rangeClamped: boolean;
  /** True when page inspection was not run. */
  inspectionSkipped: boolean;
}

export interface PdfExtractionResult {
  pageCount: number;
  pages: PdfPageResult[];
  text: string;
  summary: PdfExtractionSummary;
}

export interface PdfExtractOptions {
  maxPages: number;
  maxChars: number;
  timeoutMs: number;
  /** 1-based page numbers to read. Omit to read the whole small document. */
  pages?: number[];
}

/**
 * Port for PDF text extraction providers. The unpdf implementation lives in
 * src/services/pdf-extraction.ts and is injected by the composition root.
 */
export type PdfExtractor = (
  buffer: Buffer,
  options: PdfExtractOptions,
) => Promise<PdfExtractionResult>;

export type PdfExtractionErrorCode =
  | "ENCRYPTED"
  | "CORRUPTED"
  | "TIMEOUT"
  | "EXTRACTION_FAILED";

/**
 * Shared error contract between the PDF tool and extraction adapters.
 */
export class PdfExtractionError extends Error {
  constructor(
    public readonly code: PdfExtractionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PdfExtractionError";
  }
}

/**
 * Thrown when the document has more pages than the per-request limit and the
 * caller did not select pages.
 */
export class PdfPageSelectionRequiredError extends Error {
  constructor(
    public readonly pageCount: number,
    public readonly maxPages: number,
  ) {
    super(
      `The PDF has ${pageCount} pages; at most ${maxPages} can be read per request.`,
    );
    this.name = "PdfPageSelectionRequiredError";
  }
}

/** Thrown when every requested page is outside the document. */
export class PdfInvalidPageRangeError extends Error {
  constructor(
    public readonly pageCount: number,
    message: string,
  ) {
    super(message);
    this.name = "PdfInvalidPageRangeError";
  }
}

export interface DocxExtractionResult {
  /** Full extracted document text, before the caller's character cap. */
  text: string;
}

export interface DocxExtractOptions {
  timeoutMs: number;
}

/**
 * Port for DOCX text extraction providers. The mammoth implementation lives
 * in src/services/docx-extraction.ts and is injected by the composition root.
 * Character truncation is a tool policy, not an extractor concern, so the
 * extractor returns the full text.
 */
export type DocxExtractor = (
  buffer: Buffer,
  options: DocxExtractOptions,
) => Promise<DocxExtractionResult>;

export type DocxExtractionErrorCode =
  | "CORRUPTED"
  | "TIMEOUT"
  | "EXTRACTION_FAILED";

/**
 * Shared error contract between the DOCX tool and extraction adapters.
 */
export class DocxExtractionError extends Error {
  constructor(
    public readonly code: DocxExtractionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DocxExtractionError";
  }
}
