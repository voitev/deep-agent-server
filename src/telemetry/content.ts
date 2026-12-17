import { extractChatAttachments } from "../tools/chat-attachments.js";
import {
  REDACTED_VALUE,
  isSensitiveKey,
} from "./redaction.js";
import {
  AttachmentMetadataSchema,
  MessageContentPreviewSchema,
  ToolResultMetadataSchema,
  type MessageContentPreview,
  type RunInput,
  type TelemetryAttachmentMetadata,
  type TelemetryContentMode,
  type TelemetryJsonValue,
  type HitlDecisionType,
  type TokenUsage,
} from "./schema.js";

export interface TelemetryContentSettings {
  contentMode: TelemetryContentMode;
  previewLimit: number;
  /** Redacts secrets in a single string before truncation/writing. */
  sanitizeText?: (value: string) => string;
  /** Reports redactions applied outside sanitizeText (e.g. sensitive keys). */
  onRedaction?: (count: number) => void;
}

const ATTACHMENT_BLOCK_PATTERN =
  /\[\[CHAT_ATTACHMENTS\]\]([\s\S]*?)\[\[\/CHAT_ATTACHMENTS\]\]/g;

export function previewText(
  value: string | undefined,
  settings: TelemetryContentSettings,
): string | undefined {
  if (value === undefined || settings.contentMode === "metadata") {
    return undefined;
  }
  const sanitized = settings.sanitizeText
    ? settings.sanitizeText(value)
    : value;
  if (
    settings.contentMode === "preview" &&
    sanitized.length > settings.previewLimit
  ) {
    return sanitized.slice(0, settings.previewLimit);
  }
  return sanitized;
}

export function systemPromptForContent(
  value: string | undefined,
  settings: TelemetryContentSettings,
): string | undefined {
  if (value === undefined || settings.contentMode === "metadata") {
    return undefined;
  }
  if (settings.contentMode === "full") {
    return settings.sanitizeText ? settings.sanitizeText(value) : value;
  }
  const marker = `[system prompt: ${value.length} chars]`;
  return marker.length > settings.previewLimit
    ? marker.slice(0, settings.previewLimit)
    : marker;
}

function toJsonValueInternal(
  value: unknown,
  settings: TelemetryContentSettings,
  seen: WeakSet<object>,
  depth: number,
): TelemetryJsonValue | undefined {
  if (depth > 20) {
    return previewText("[max depth]", settings);
  }
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    return previewText(value, settings);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") {
    return previewText(value.toString(), settings);
  }
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      return previewText("[circular]", settings);
    }
    seen.add(value);
    if (Array.isArray(value)) {
      const items: TelemetryJsonValue[] = [];
      for (const item of value) {
        const converted = toJsonValueInternal(item, settings, seen, depth + 1);
        if (converted !== undefined) {
          items.push(converted);
        }
      }
      seen.delete(value);
      return items;
    }
    const object: Record<string, TelemetryJsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      const safeKey = settings.sanitizeText
        ? settings.sanitizeText(key)
        : key;
      if (isSensitiveKey(key) && item !== undefined && item !== null) {
        settings.onRedaction?.(1);
        const marker = previewText(REDACTED_VALUE, settings);
        if (marker !== undefined) {
          object[safeKey] = marker;
        }
        continue;
      }
      const converted = toJsonValueInternal(item, settings, seen, depth + 1);
      if (converted !== undefined) {
        object[safeKey] = converted;
      }
    }
    seen.delete(value);
    return object;
  }
  return undefined;
}

export function sanitizeJsonForContent(
  value: unknown,
  settings: TelemetryContentSettings,
): TelemetryJsonValue | undefined {
  if (settings.contentMode === "metadata") {
    return undefined;
  }
  return toJsonValueInternal(value, settings, new WeakSet<object>(), 0);
}

export function stringifyArgsForContent(
  args: unknown,
  settings: TelemetryContentSettings,
): string | undefined {
  if (settings.contentMode === "metadata") {
    return undefined;
  }
  const sanitized = sanitizeJsonForContent(args, settings);
  if (sanitized === undefined) {
    return undefined;
  }
  const serialized = JSON.stringify(sanitized);
  return previewText(serialized, settings);
}

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (block && typeof block === "object") {
      const record = block as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") {
        parts.push(record.text);
      }
    }
  }
  return parts.join("\n");
}

export function messageRole(message: unknown): string {
  if (!message || typeof message !== "object") {
    return "unknown";
  }
  const candidate = message as {
    _getType?: () => string;
    getType?: () => string;
  };
  const rawType =
    typeof candidate._getType === "function"
      ? candidate._getType()
      : typeof candidate.getType === "function"
        ? candidate.getType()
        : "unknown";
  switch (rawType) {
    case "human":
      return "user";
    case "ai":
      return "assistant";
    case "system":
      return "system";
    case "tool":
      return "tool";
    default:
      return rawType || "unknown";
  }
}

export function extractMessageText(message: unknown): string {
  if (!message || typeof message !== "object") {
    return "";
  }
  return extractTextContent((message as { content?: unknown }).content);
}

export function countMessagesChars(messages: unknown[]): number {
  return messages.reduce<number>((total, message) => {
    return total + extractMessageText(message).length;
  }, 0);
}

export function buildMessagePreviews(
  messages: unknown[],
  settings: TelemetryContentSettings,
): MessageContentPreview[] | undefined {
  if (settings.contentMode === "metadata") {
    return undefined;
  }
  return messages.map((message) =>
    MessageContentPreviewSchema.parse({
      role: messageRole(message),
      content: previewText(extractMessageText(message), settings) ?? "",
    }),
  );
}

function attachmentMetadata(
  attachments: ReturnType<typeof extractChatAttachments>,
): TelemetryAttachmentMetadata[] {
  const result: TelemetryAttachmentMetadata[] = [];
  for (const attachment of attachments) {
    const parsed = AttachmentMetadataSchema.safeParse({
      id: attachment.id,
      kind: attachment.kind,
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      size: attachment.size,
    });
    if (parsed.success) {
      result.push(parsed.data);
    }
  }
  return result;
}

export function buildRunInput(
  messages: unknown,
  settings: TelemetryContentSettings,
): RunInput | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }
  let lastHuman: unknown;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const type =
      message && typeof message === "object"
        ? (message as { _getType?: () => string })._getType?.()
        : undefined;
    if (type === "human") {
      lastHuman = message;
      break;
    }
  }
  if (!lastHuman) {
    return undefined;
  }

  const content = (lastHuman as { content?: unknown }).content;
  const rawText = extractTextContent(content);
  const attachments = attachmentMetadata(extractChatAttachments(content));
  const userText = rawText.replace(ATTACHMENT_BLOCK_PATTERN, "").trim();
  const text = previewText(userText, settings);

  return {
    role: "user",
    chars: userText.length,
    ...(text !== undefined ? { text } : {}),
    attachments,
  };
}

function asNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * Best-effort extraction of structured fetch_* result metadata. The tool
 * output stays untouched for the LLM; malformed payloads simply yield no
 * metadata.
 */
export function parseFetchResultMetadata(
  toolName: string,
  resultText: string,
) {
  if (!toolName.startsWith("fetch_")) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultText);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const summary =
    record.summary && typeof record.summary === "object" && !Array.isArray(record.summary)
      ? (record.summary as Record<string, unknown>)
      : undefined;

  const pagesArray = Array.isArray(record.pages) ? record.pages : undefined;
  const pageNumbers = pagesArray
    ?.map((page) =>
      page && typeof page === "object"
        ? asNonNegativeInt((page as Record<string, unknown>).page)
        : undefined,
    )
    .filter((page): page is number => page !== undefined && page > 0);

  const fetch = {
    kind: asString(record.kind),
    format: asString(record.format),
    mimeType: asString(record.mimeType),
    bytes: asNonNegativeInt(record.bytes),
    pageCount:
      asNonNegativeInt(record.pageCount) ??
      asNonNegativeInt(summary?.totalPages) ??
      (pagesArray ? pagesArray.length : undefined),
    selectedPageCount:
      asNonNegativeInt(summary?.selectedPages) ??
      (pagesArray ? pagesArray.length : undefined),
    pageNumbers: pageNumbers && pageNumbers.length > 0 ? pageNumbers : undefined,
    truncated: asBoolean(record.truncated) ?? asBoolean(summary?.truncated),
    extractedChars:
      asNonNegativeInt(summary?.extractedChars) ??
      asNonNegativeInt(record.chars) ??
      (typeof record.text === "string" ? record.text.length : undefined),
    maxChars: asNonNegativeInt(summary?.maxChars) ?? asNonNegativeInt(record.maxChars),
    inspectionSkipped: asBoolean(summary?.inspectionSkipped),
    rangeClamped: asBoolean(summary?.rangeClamped),
    model: asString(record.model),
  };

  const compact = Object.fromEntries(
    Object.entries(fetch).filter(([, value]) => value !== undefined),
  );
  if (Object.keys(compact).length === 0) {
    return undefined;
  }
  const parsedMetadata = ToolResultMetadataSchema.safeParse({ fetch: compact });
  return parsedMetadata.success ? parsedMetadata.data : undefined;
}

export interface ExtractedInterrupt {
  interruptId?: string;
  actionRequestNames: string[];
  actionRequests: Array<{ name: string; args?: unknown }>;
}

export function extractInterruptActionRequests(
  interrupts: unknown,
  fallback: { toolName: string; args: unknown },
): ExtractedInterrupt {
  const requests: Array<{ name: string; args?: unknown }> = [];
  let interruptId: string | undefined;

  if (Array.isArray(interrupts)) {
    for (const interrupt of interrupts) {
      if (!interrupt || typeof interrupt !== "object") {
        continue;
      }
      const entry = interrupt as { id?: unknown; value?: unknown };
      if (interruptId === undefined && typeof entry.id === "string" && entry.id) {
        interruptId = entry.id;
      }
      const value = entry.value;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        const rawRequests = Array.isArray(record.actionRequests)
          ? record.actionRequests
          : Array.isArray(record.action_requests)
            ? record.action_requests
            : undefined;
        if (rawRequests) {
          for (const rawRequest of rawRequests) {
            if (!rawRequest || typeof rawRequest !== "object") {
              continue;
            }
            const request = rawRequest as Record<string, unknown>;
            if (typeof request.name === "string" && request.name.length > 0) {
              requests.push({
                name: request.name,
                args: request.args ?? request.arguments,
              });
            }
          }
        }
      }
    }
  }

  if (requests.length === 0 && fallback.toolName) {
    requests.push({ name: fallback.toolName, args: fallback.args });
  }

  return {
    ...(interruptId !== undefined ? { interruptId } : {}),
    actionRequestNames: requests.map((request) => request.name),
    actionRequests: requests,
  };
}

export interface ExtractedResume {
  decisionTypes: HitlDecisionType[];
  resumeValue?: unknown;
  editedAction?: unknown;
  resumeMessage?: string;
}

const VALID_DECISIONS = new Set(["approve", "edit", "reject"]);

export function extractResumeDecision(resumeValues: unknown[]): ExtractedResume {
  const decisionTypes: HitlDecisionType[] = [];
  let editedAction: unknown;
  let resumeMessage: string | undefined;

  const resumeValue =
    resumeValues.length === 0
      ? undefined
      : resumeValues.length === 1
        ? resumeValues[0]
        : resumeValues;

  for (const value of resumeValues) {
    if (!value || typeof value !== "object") {
      continue;
    }
    const record = value as Record<string, unknown>;
    const decisions = Array.isArray(record.decisions)
      ? record.decisions
      : typeof record.type === "string"
        ? [record]
        : [];
    for (const decision of decisions) {
      if (!decision || typeof decision !== "object") {
        continue;
      }
      const entry = decision as Record<string, unknown>;
      if (
        typeof entry.type === "string" &&
        VALID_DECISIONS.has(entry.type)
      ) {
        decisionTypes.push(entry.type as HitlDecisionType);
      }
      if (entry.editedAction !== undefined) {
        editedAction = entry.editedAction;
      }
      if (typeof entry.message === "string" && entry.message.length > 0) {
        resumeMessage = entry.message;
      }
    }
    if (typeof record.message === "string" && record.message.length > 0) {
      resumeMessage ??= record.message;
    }
  }

  return {
    decisionTypes,
    ...(resumeValue !== undefined ? { resumeValue } : {}),
    ...(editedAction !== undefined ? { editedAction } : {}),
    ...(resumeMessage !== undefined ? { resumeMessage } : {}),
  };
}

export function readResumeValuesFromRuntime(runtime: unknown): unknown[] {
  if (!runtime || typeof runtime !== "object") {
    return [];
  }
  const configurable = (runtime as { configurable?: unknown }).configurable;
  if (!configurable || typeof configurable !== "object") {
    return [];
  }
  const record = configurable as Record<string, unknown>;
  const scratchpad = record.__pregel_scratchpad as
    | { resume?: unknown; nullResume?: unknown }
    | undefined;
  const values: unknown[] = [];
  if (Array.isArray(scratchpad?.resume)) {
    values.push(...scratchpad.resume);
  } else if (scratchpad?.resume !== undefined) {
    values.push(scratchpad.resume);
  }

  // LangGraph keeps a plain Command({ resume }) value on nullResume until
  // interrupt() consumes it. Reading it here preserves the value without
  // consuming or mutating the graph's pending resume state.
  if (values.length === 0 && scratchpad?.nullResume !== undefined) {
    values.push(scratchpad.nullResume);
  }

  if (values.length === 0) {
    const resumeMap = record.__pregel_resume_map;
    if (resumeMap && typeof resumeMap === "object") {
      values.push(...Object.values(resumeMap as Record<string, unknown>));
    }
  }
  return values;
}

export function readThreadIdFromRuntime(runtime: unknown): string | undefined {
  if (!runtime || typeof runtime !== "object") {
    return undefined;
  }
  const configurable = (runtime as { configurable?: unknown }).configurable;
  if (!configurable || typeof configurable !== "object") {
    return undefined;
  }
  const threadId = (configurable as { thread_id?: unknown }).thread_id;
  return typeof threadId === "string" && threadId.trim()
    ? threadId.trim()
    : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Maps LangChain usage metadata (for example ChatOpenRouter's converted
 * `usage_metadata`) to the telemetry token usage shape. Missing provider
 * fields are omitted, never replaced with zero.
 */
export function tokenUsageFromMetadata(
  metadata: unknown,
): TokenUsage | undefined {
  if (!metadata || typeof metadata !== "object") {
    return undefined;
  }
  const record = metadata as Record<string, unknown>;
  const inputDetails =
    record.input_token_details &&
    typeof record.input_token_details === "object"
      ? (record.input_token_details as Record<string, unknown>)
      : undefined;
  const outputDetails =
    record.output_token_details &&
    typeof record.output_token_details === "object"
      ? (record.output_token_details as Record<string, unknown>)
      : undefined;

  const usage = {
    inputTokens: nonNegativeNumber(record.input_tokens),
    outputTokens: nonNegativeNumber(record.output_tokens),
    totalTokens: nonNegativeNumber(record.total_tokens),
    cacheReadTokens: nonNegativeNumber(inputDetails?.cache_read),
    cacheWriteTokens:
      nonNegativeNumber(inputDetails?.cache_write) ??
      nonNegativeNumber(inputDetails?.cache_creation),
    reasoningTokens: nonNegativeNumber(outputDetails?.reasoning),
  };
  const compact = Object.fromEntries(
    Object.entries(usage).filter(([, value]) => value !== undefined),
  );
  return Object.keys(compact).length > 0 ? (compact as TokenUsage) : undefined;
}
