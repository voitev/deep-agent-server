import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

/**
 * Version 1 of the per-run telemetry contract.
 *
 * One JSONL line represents one run segment: a single invocation slice of a
 * logical run. A new user question starts a new run (segmentIndex 0); a HITL
 * resume continues the same runId as the next segment. Partial records for
 * interrupted, errored and cancelled segments are valid records.
 */
export const RUN_TELEMETRY_SCHEMA_VERSION = 1 as const;
export const DEFAULT_TELEMETRY_PREVIEW_LIMIT = 400;

export const TelemetryContentModeSchema = z.enum(["metadata", "preview", "full"]);
export type TelemetryContentMode = z.infer<typeof TelemetryContentModeSchema>;

export const RunStatusSchema = z.enum([
  "success",
  "error",
  "interrupted",
  "cancelled",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const TelemetryEventStatusSchema = z.enum([
  "success",
  "error",
  "timeout",
  "interrupted",
  "cancelled",
]);
export type TelemetryEventStatus = z.infer<typeof TelemetryEventStatusSchema>;

export const ModelCapabilityRoleSchema = z.enum([
  "agent",
  "structured",
  "vision",
  "transcription",
]);
export type TelemetryModelRole = z.infer<typeof ModelCapabilityRoleSchema>;

/**
 * JSON-compatible values are allowed in structured HITL payloads. They are
 * still subject to recursive string redaction and preview truncation before
 * being written to a sink.
 */
export type TelemetryJsonValue =
  | string
  | number
  | boolean
  | null
  | TelemetryJsonValue[]
  | { [key: string]: TelemetryJsonValue };

export const TelemetryJsonValueSchema: z.ZodType<TelemetryJsonValue> = z.lazy(
  () =>
    z.union([
      z.string(),
      z.number().finite(),
      z.boolean(),
      z.null(),
      z.array(TelemetryJsonValueSchema),
      z.record(z.string(), TelemetryJsonValueSchema),
    ]),
);

export const TelemetryModelRefSchema = z.strictObject({
  id: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
});
export type TelemetryModelRef = z.infer<typeof TelemetryModelRefSchema>;

/**
 * The agent role is mandatory in every profile; optional roles are present
 * only when the selected profile resolves them.
 */
export const TelemetryModelsSchema = z.strictObject({
  agent: TelemetryModelRefSchema,
  structured: TelemetryModelRefSchema.optional(),
  vision: TelemetryModelRefSchema.optional(),
  transcription: TelemetryModelRefSchema.optional(),
});
export type TelemetryModels = z.infer<typeof TelemetryModelsSchema>;

export const TokenUsageSchema = z.strictObject({
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional(),
  cacheReadTokens: z.number().nonnegative().optional(),
  cacheWriteTokens: z.number().nonnegative().optional(),
  reasoningTokens: z.number().nonnegative().optional(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

/**
 * Counter snapshot stored in the record and persisted (without content) in the
 * checkpoint telemetryState. Counters are always present; token fields are
 * present only when a provider reported them.
 */
export const UsageCountersSchema = z.strictObject({
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional(),
  cacheReadTokens: z.number().nonnegative().optional(),
  cacheWriteTokens: z.number().nonnegative().optional(),
  reasoningTokens: z.number().nonnegative().optional(),
  transcriptionSeconds: z.number().nonnegative().optional(),
  transcriptionTokens: z.number().nonnegative().optional(),
  llmCalls: z.number().int().nonnegative(),
  visionCalls: z.number().int().nonnegative(),
  transcriptionCalls: z.number().int().nonnegative(),
});
export type UsageCounters = z.infer<typeof UsageCountersSchema>;

const ToolCounterFieldsSchema = z.strictObject({
  calls: z.number().int().nonnegative(),
  success: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
  timeout: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
});

export const ToolCountersSchema = z.strictObject({
  calls: z.number().int().nonnegative(),
  success: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
  timeout: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  byName: z.record(z.string().min(1), ToolCounterFieldsSchema),
});
export type ToolCounters = z.infer<typeof ToolCountersSchema>;

export const TranscriptionCallUsageSchema = z.strictObject({
  seconds: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional(),
});
export type TranscriptionCallUsage = z.infer<
  typeof TranscriptionCallUsageSchema
>;

const EventBaseShape = {
  at: z.string().datetime({ offset: true }),
  durationMs: z.number().int().nonnegative(),
  status: TelemetryEventStatusSchema,
};

export const MessageContentPreviewSchema = z.strictObject({
  role: z.string().min(1),
  content: z.string(),
});
export type MessageContentPreview = z.infer<
  typeof MessageContentPreviewSchema
>;

export const AgentStepKindSchema = z.enum(["node", "step", "subagent"]);
export type AgentStepKind = z.infer<typeof AgentStepKindSchema>;

export const AgentStepEventSchema = z.strictObject({
  type: z.literal("agent_step"),
  ...EventBaseShape,
  step: z.number().int().positive(),
  name: z.string().min(1),
  kind: AgentStepKindSchema,
  parentStep: z.number().int().positive().optional(),
});
export type AgentStepEvent = z.infer<typeof AgentStepEventSchema>;

export const LlmCallEventSchema = z.strictObject({
  type: z.literal("llm_call"),
  ...EventBaseShape,
  role: z.enum(["agent", "structured"]),
  provider: z.string().optional(),
  model: z.string().optional(),
  finishReason: z.string().optional(),
  streaming: z.boolean(),
  requestMessageCount: z.number().int().nonnegative(),
  requestChars: z.number().int().nonnegative(),
  responseChars: z.number().int().nonnegative(),
  systemPromptLength: z.number().int().nonnegative(),
  /** Preview mode stores a marker; full mode stores the redacted prompt. */
  systemPrompt: z.string().optional(),
  messages: z.array(MessageContentPreviewSchema).optional(),
  response: z.string().optional(),
  toolCallNames: z.array(z.string()).optional(),
  usage: TokenUsageSchema.optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
});
export type LlmCallEvent = z.infer<typeof LlmCallEventSchema>;

/**
 * Typed metadata for `fetch_*` tools. It stays in metadata mode and never
 * contains file bytes or file content.
 */
export const ToolFetchMetadataSchema = z.strictObject({
  kind: z.string().min(1).optional(),
  format: z.string().min(1).optional(),
  mimeType: z.string().min(1).optional(),
  bytes: z.number().int().nonnegative().optional(),
  pageCount: z.number().int().nonnegative().optional(),
  selectedPageCount: z.number().int().nonnegative().optional(),
  pageNumbers: z.array(z.number().int().positive()).optional(),
  truncated: z.boolean().optional(),
  extractedChars: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().nonnegative().optional(),
  inspectionSkipped: z.boolean().optional(),
  rangeClamped: z.boolean().optional(),
  model: z.string().min(1).optional(),
});
export type ToolFetchMetadata = z.infer<typeof ToolFetchMetadataSchema>;

export const ToolResultMetadataSchema = z.strictObject({
  fetch: ToolFetchMetadataSchema.optional(),
});
export type ToolResultMetadata = z.infer<typeof ToolResultMetadataSchema>;

export const ToolCallEventSchema = z.strictObject({
  type: z.literal("tool_call"),
  ...EventBaseShape,
  toolName: z.string().min(1),
  callId: z.string().min(1).optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  argKeys: z.array(z.string()).optional(),
  /** Preview: truncated JSON string. Full: full sanitized JSON string. */
  args: z.string().optional(),
  resultChars: z.number().int().nonnegative(),
  /** Preview: truncated text. Full: full sanitized text. */
  result: z.string().optional(),
  resultMetadata: ToolResultMetadataSchema.optional(),
});
export type ToolCallEvent = z.infer<typeof ToolCallEventSchema>;

export const TranscriptionCallEventSchema = z.strictObject({
  type: z.literal("transcription_call"),
  ...EventBaseShape,
  provider: z.string().optional(),
  model: z.string().optional(),
  format: z.string().min(1).optional(),
  language: z.string().optional(),
  requestedLanguage: z.string().optional(),
  audioDurationSeconds: z.number().nonnegative().optional(),
  usage: TranscriptionCallUsageSchema.optional(),
  textChars: z.number().int().nonnegative(),
  /** Preview: truncated transcript. Full: full sanitized transcript. */
  text: z.string().optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
});
export type TranscriptionCallEvent = z.infer<
  typeof TranscriptionCallEventSchema
>;

export const VisionCallEventSchema = z.strictObject({
  type: z.literal("vision_call"),
  ...EventBaseShape,
  provider: z.string().optional(),
  model: z.string().optional(),
  taskChars: z.number().int().nonnegative(),
  /** Preview: truncated task. Full: full sanitized task. */
  task: z.string().optional(),
  responseChars: z.number().int().nonnegative(),
  /** Preview: truncated response. Full: full sanitized response. */
  response: z.string().optional(),
  usage: TokenUsageSchema.optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
});
export type VisionCallEvent = z.infer<typeof VisionCallEventSchema>;

export const HitlActionRequestSchema = z.strictObject({
  name: z.string().min(1),
  args: TelemetryJsonValueSchema.optional(),
});
export type HitlActionRequest = z.infer<typeof HitlActionRequestSchema>;

export const HitlDecisionTypeSchema = z.enum(["approve", "edit", "reject"]);
export type HitlDecisionType = z.infer<typeof HitlDecisionTypeSchema>;

export const HitlInterruptEventSchema = z.strictObject({
  type: z.literal("hitl_interrupt"),
  ...EventBaseShape,
  interruptId: z.string().min(1).optional(),
  toolName: z.string().min(1).optional(),
  callId: z.string().min(1).optional(),
  actionRequestNames: z.array(z.string().min(1)),
  /** Metadata: omitted. Preview: sanitized/truncated. Full: full sanitized. */
  actionRequests: z.array(HitlActionRequestSchema).optional(),
});
export type HitlInterruptEvent = z.infer<typeof HitlInterruptEventSchema>;

export const HitlResumeEventSchema = z.strictObject({
  type: z.literal("hitl_resume"),
  ...EventBaseShape,
  decisionTypes: z.array(HitlDecisionTypeSchema),
  /** Metadata: omitted. Preview: sanitized/truncated. Full: full sanitized. */
  resume: TelemetryJsonValueSchema.optional(),
  editedAction: TelemetryJsonValueSchema.optional(),
  resumeMessage: z.string().optional(),
  waitedMs: z.number().int().nonnegative().optional(),
});
export type HitlResumeEvent = z.infer<typeof HitlResumeEventSchema>;

export const ErrorSourceSchema = z.enum([
  "agent",
  "model",
  "tool",
  "interrupt",
  "transcription",
  "vision",
]);
export type ErrorSource = z.infer<typeof ErrorSourceSchema>;

export const ErrorEventSchema = z.strictObject({
  type: z.literal("error"),
  ...EventBaseShape,
  source: ErrorSourceSchema,
  name: z.string().optional(),
  code: z.string().optional(),
  /** Metadata: omitted. Preview: truncated and redacted. Full: sanitized. */
  message: z.string().optional(),
});
export type ErrorEvent = z.infer<typeof ErrorEventSchema>;

export const CancellationEventSchema = z.strictObject({
  type: z.literal("cancellation"),
  ...EventBaseShape,
  reason: z.string().min(1),
  /** Metadata: omitted. Preview: truncated and redacted. Full: sanitized. */
  message: z.string().optional(),
});
export type CancellationEvent = z.infer<typeof CancellationEventSchema>;

export const RunEventSchema = z.discriminatedUnion("type", [
  AgentStepEventSchema,
  LlmCallEventSchema,
  ToolCallEventSchema,
  TranscriptionCallEventSchema,
  VisionCallEventSchema,
  HitlInterruptEventSchema,
  HitlResumeEventSchema,
  ErrorEventSchema,
  CancellationEventSchema,
]);
export type RunEvent = z.infer<typeof RunEventSchema>;

export const AttachmentMetadataSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.string().min(1),
  filename: z.string(),
  mimeType: z.string().min(1),
  size: z.number().int().nonnegative(),
});
export type TelemetryAttachmentMetadata = z.infer<
  typeof AttachmentMetadataSchema
>;

export const RunInputSchema = z.strictObject({
  role: z.literal("user"),
  chars: z.number().int().nonnegative(),
  /** Present in preview/full content modes only. */
  text: z.string().optional(),
  attachments: z.array(AttachmentMetadataSchema),
});
export type RunInput = z.infer<typeof RunInputSchema>;

type RefinementContext = z.RefinementCtx;

function addIssue(
  ctx: RefinementContext,
  path: (string | number)[],
  message: string,
): void {
  ctx.addIssue({ code: "custom", path, message });
}

function forbidContentInMetadata(
  ctx: RefinementContext,
  value: unknown,
  path: (string | number)[],
): void {
  if (value !== undefined) {
    addIssue(
      ctx,
      path,
      `${path.join(".")} is not allowed in metadata content mode`,
    );
  }
}

function checkPreviewString(
  ctx: RefinementContext,
  value: string | undefined,
  previewLimit: number,
  path: (string | number)[],
): void {
  if (value !== undefined && value.length > previewLimit) {
    addIssue(
      ctx,
      path,
      `${path.join(".")} exceeds previewLimit (${previewLimit})`,
    );
  }
}

function checkPreviewJson(
  ctx: RefinementContext,
  value: TelemetryJsonValue | undefined,
  previewLimit: number,
  path: (string | number)[],
): void {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value === "string") {
    checkPreviewString(ctx, value, previewLimit, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      checkPreviewJson(ctx, item, previewLimit, [...path, index]),
    );
    return;
  }
  if (typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      checkPreviewJson(ctx, item, previewLimit, [...path, key]);
    }
  }
}

const USAGE_OPTIONAL_NUMERIC_FIELDS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "transcriptionSeconds",
  "transcriptionTokens",
] as const;

function refineUsageCounters(
  ctx: RefinementContext,
  record: RunSegmentRecord,
): void {
  for (const field of USAGE_OPTIONAL_NUMERIC_FIELDS) {
    const segmentValue = record.usage.segment[field];
    const accumulatedValue = record.usage.accumulated[field];
    if (segmentValue !== undefined) {
      if (accumulatedValue === undefined) {
        addIssue(
          ctx,
          ["usage", "accumulated", field],
          `accumulated.${field} is required when segment.${field} is present`,
        );
      } else if (accumulatedValue < segmentValue) {
        addIssue(
          ctx,
          ["usage", "accumulated", field],
          `accumulated.${field} must be >= segment.${field}`,
        );
      }
    }
  }

  const segmentIntFields = [
    "llmCalls",
    "visionCalls",
    "transcriptionCalls",
  ] as const;
  for (const field of segmentIntFields) {
    if (record.usage.accumulated[field] < record.usage.segment[field]) {
      addIssue(
        ctx,
        ["usage", "accumulated", field],
        `accumulated.${field} must be >= segment.${field}`,
      );
    }
  }
}

const TOOL_COUNTER_FIELDS = [
  "calls",
  "success",
  "error",
  "timeout",
  "cancelled",
] as const;

function refineToolCounters(
  ctx: RefinementContext,
  record: RunSegmentRecord,
): void {
  for (const field of TOOL_COUNTER_FIELDS) {
    if (record.tools.accumulated[field] < record.tools.segment[field]) {
      addIssue(
        ctx,
        ["tools", "accumulated", field],
        `accumulated.${field} must be >= segment.${field}`,
      );
    }
  }

  for (const [name, segmentCounters] of Object.entries(
    record.tools.segment.byName,
  )) {
    const accumulatedCounters = record.tools.accumulated.byName[name];
    if (!accumulatedCounters) {
      addIssue(
        ctx,
        ["tools", "accumulated", "byName", name],
        `accumulated.byName.${name} is required when segment has it`,
      );
      continue;
    }
    for (const field of TOOL_COUNTER_FIELDS) {
      if (accumulatedCounters[field] < segmentCounters[field]) {
        addIssue(
          ctx,
          ["tools", "accumulated", "byName", name, field],
          `accumulated.byName.${name}.${field} must be >= segment value`,
        );
      }
    }
  }
}

function refineEventContent(
  ctx: RefinementContext,
  event: RunEvent,
  mode: TelemetryContentMode,
  previewLimit: number,
  basePath: (string | number)[],
): void {
  const isMetadata = mode === "metadata";
  const isPreview = mode === "preview";
  const forbid = (value: unknown, field: string) => {
    if (isMetadata) {
      forbidContentInMetadata(ctx, value, [...basePath, field]);
    }
  };
  const checkString = (value: string | undefined, field: string) => {
    if (isPreview) {
      checkPreviewString(ctx, value, previewLimit, [...basePath, field]);
    }
  };
  const checkJson = (
    value: TelemetryJsonValue | undefined,
    field: string,
  ) => {
    if (isPreview) {
      checkPreviewJson(ctx, value, previewLimit, [...basePath, field]);
    }
  };

  switch (event.type) {
    case "agent_step":
      return;

    case "llm_call":
      forbid(event.systemPrompt, "systemPrompt");
      forbid(event.messages, "messages");
      forbid(event.response, "response");
      forbid(event.errorMessage, "errorMessage");
      checkString(event.systemPrompt, "systemPrompt");
      checkString(event.response, "response");
      checkString(event.errorMessage, "errorMessage");
      event.messages?.forEach((message, index) =>
        checkString(message.content, `messages.${index}.content`),
      );
      return;

    case "tool_call":
      forbid(event.args, "args");
      forbid(event.result, "result");
      forbid(event.errorMessage, "errorMessage");
      checkString(event.args, "args");
      checkString(event.result, "result");
      checkString(event.errorMessage, "errorMessage");
      return;

    case "transcription_call":
      forbid(event.text, "text");
      forbid(event.errorMessage, "errorMessage");
      checkString(event.text, "text");
      checkString(event.errorMessage, "errorMessage");
      return;

    case "vision_call":
      forbid(event.task, "task");
      forbid(event.response, "response");
      forbid(event.errorMessage, "errorMessage");
      checkString(event.task, "task");
      checkString(event.response, "response");
      checkString(event.errorMessage, "errorMessage");
      return;

    case "hitl_interrupt":
      forbid(event.actionRequests, "actionRequests");
      if (isPreview) {
        event.actionRequests?.forEach((request, index) => {
          checkPreviewJson(
            ctx,
            request.args,
            previewLimit,
            [...basePath, "actionRequests", index, "args"],
          );
        });
      }
      return;

    case "hitl_resume":
      forbid(event.resume, "resume");
      forbid(event.editedAction, "editedAction");
      forbid(event.resumeMessage, "resumeMessage");
      checkJson(event.resume, "resume");
      checkJson(event.editedAction, "editedAction");
      checkString(event.resumeMessage, "resumeMessage");
      return;

    case "error":
      if (isMetadata) {
        forbidContentInMetadata(ctx, event.message, [...basePath, "message"]);
      } else if (event.message === undefined || event.message.length === 0) {
        addIssue(
          ctx,
          [...basePath, "message"],
          "error.message is required in preview/full content mode",
        );
      } else if (isPreview) {
        checkPreviewString(ctx, event.message, previewLimit, [
          ...basePath,
          "message",
        ]);
      }
      return;

    case "cancellation":
      forbid(event.message, "message");
      checkString(event.message, "message");
      return;
  }
}

export const RunSegmentRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(RUN_TELEMETRY_SCHEMA_VERSION),
    runId: z.string().min(1),
    segmentId: z.string().min(1),
    segmentIndex: z.number().int().nonnegative(),
    threadId: z.string().min(1),
    graphId: z.string().min(1),
    assistantId: z.string().min(1),
    profileId: z.string().min(1),
    models: TelemetryModelsSchema,
    status: RunStatusSchema,
    /** True while the segment ended in a HITL interrupt and awaits resume. */
    hitlPaused: z.boolean(),
    startedAt: z.string().datetime({ offset: true }),
    endedAt: z.string().datetime({ offset: true }),
    durationMs: z.number().int().nonnegative(),
    events: z.array(RunEventSchema),
    usage: z.strictObject({
      segment: UsageCountersSchema,
      accumulated: UsageCountersSchema,
    }),
    tools: z.strictObject({
      segment: ToolCountersSchema,
      accumulated: ToolCountersSchema,
    }),
    contentMode: TelemetryContentModeSchema,
    previewLimit: z.number().int().positive(),
    redactions: z.number().int().nonnegative(),
    /** Required for segmentIndex 0; absent for resumed segments. */
    input: RunInputSchema.optional(),
  })
  .superRefine((record, ctx) => {
    const startedMs = Date.parse(record.startedAt);
    const endedMs = Date.parse(record.endedAt);
    if (endedMs < startedMs) {
      addIssue(ctx, ["endedAt"], "endedAt must be >= startedAt");
    } else if (record.durationMs !== endedMs - startedMs) {
      addIssue(
        ctx,
        ["durationMs"],
        "durationMs must equal endedAt - startedAt in milliseconds",
      );
    }

    const expectedHitlPaused = record.status === "interrupted";
    if (record.hitlPaused !== expectedHitlPaused) {
      addIssue(
        ctx,
        ["hitlPaused"],
        "hitlPaused must be true exactly when status is interrupted",
      );
    }

    if (record.segmentIndex === 0 && record.input === undefined) {
      addIssue(ctx, ["input"], "input is required for segmentIndex 0");
    }
    if (record.segmentIndex > 0 && record.input !== undefined) {
      addIssue(
        ctx,
        ["input"],
        "input is allowed only on segmentIndex 0 of a logical run",
      );
    }

    if (record.input) {
      if (record.input.text !== undefined) {
        if (record.contentMode === "metadata") {
          forbidContentInMetadata(ctx, record.input.text, ["input", "text"]);
        } else if (record.contentMode === "preview") {
          checkPreviewString(ctx, record.input.text, record.previewLimit, [
            "input",
            "text",
          ]);
        }
        if (record.input.text.length > record.input.chars) {
          addIssue(
            ctx,
            ["input", "chars"],
            "input.chars must be >= input.text length",
          );
        }
      }
    }

    record.events.forEach((event, index) => {
      refineEventContent(
        ctx,
        event,
        record.contentMode,
        record.previewLimit,
        ["events", index],
      );
    });

    refineUsageCounters(ctx, record);
    refineToolCounters(ctx, record);
  });
export type RunSegmentRecord = z.infer<typeof RunSegmentRecordSchema>;

/**
 * Logical run view assembled from validated segment records. JSONL remains
 * segment-based; this representation is for consumers that group records by
 * runId (lab, debugging tools, tests).
 */
export const RunRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(RUN_TELEMETRY_SCHEMA_VERSION),
    runId: z.string().min(1),
    threadId: z.string().min(1),
    profileId: z.string().min(1),
    models: TelemetryModelsSchema,
    status: RunStatusSchema,
    hitlPaused: z.boolean(),
    startedAt: z.string().datetime({ offset: true }),
    endedAt: z.string().datetime({ offset: true }),
    /** Sum of active segment durations (excludes HITL wait time). */
    durationMs: z.number().int().nonnegative(),
    /** Sum of gaps between consecutive segments (HITL wait time). */
    waitedMs: z.number().int().nonnegative(),
    segments: z.array(RunSegmentRecordSchema).min(1),
    usage: UsageCountersSchema,
    tools: ToolCountersSchema,
    contentMode: TelemetryContentModeSchema,
    previewLimit: z.number().int().positive(),
    redactions: z.number().int().nonnegative(),
  })
  .superRefine((record, ctx) => {
    const first = record.segments[0];
    if (!first) {
      return;
    }

    if (record.runId !== first.runId) {
      addIssue(ctx, ["runId"], "runId must match the first segment");
    }
    if (record.threadId !== first.threadId) {
      addIssue(ctx, ["threadId"], "threadId must match the first segment");
    }
    if (record.profileId !== first.profileId) {
      addIssue(ctx, ["profileId"], "profileId must match the first segment");
    }
    if (!isDeepStrictEqual(record.models, first.models)) {
      addIssue(ctx, ["models"], "models must match the first segment");
    }
    if (record.contentMode !== first.contentMode) {
      addIssue(
        ctx,
        ["contentMode"],
        "contentMode must match the first segment",
      );
    }
    if (record.previewLimit !== first.previewLimit) {
      addIssue(
        ctx,
        ["previewLimit"],
        "previewLimit must match the first segment",
      );
    }

    let durationMs = 0;
    let waitedMs = 0;
    let redactions = 0;

    record.segments.forEach((segment, index) => {
      const path = ["segments", index];
      if (segment.segmentIndex !== index) {
        addIssue(
          ctx,
          [...path, "segmentIndex"],
          `segmentIndex must be contiguous starting at 0 (expected ${index})`,
        );
      }
      if (segment.runId !== first.runId) {
        addIssue(
          ctx,
          [...path, "runId"],
          "all segments must belong to the same runId",
        );
      }
      if (segment.threadId !== first.threadId) {
        addIssue(
          ctx,
          [...path, "threadId"],
          "all segments must belong to the same threadId",
        );
      }
      if (segment.profileId !== first.profileId) {
        addIssue(
          ctx,
          [...path, "profileId"],
          "all segments must belong to the same profileId",
        );
      }
      if (!isDeepStrictEqual(segment.models, first.models)) {
        addIssue(
          ctx,
          [...path, "models"],
          "all segments must use the same resolved models",
        );
      }
      if (segment.contentMode !== first.contentMode) {
        addIssue(
          ctx,
          [...path, "contentMode"],
          "all segments must use the same contentMode",
        );
      }
      if (segment.previewLimit !== first.previewLimit) {
        addIssue(
          ctx,
          [...path, "previewLimit"],
          "all segments must use the same previewLimit",
        );
      }

      if (index > 0) {
        const previous = record.segments[index - 1];
        if (previous && previous.status !== "interrupted") {
          addIssue(
            ctx,
            path,
            "a follow-up segment is only valid after an interrupted segment",
          );
        }
        if (!segment.events.some((event) => event.type === "hitl_resume")) {
          addIssue(
            ctx,
            [...path, "events"],
            "resumed segments must contain a hitl_resume event",
          );
        }
        if (previous) {
          const gap =
            Date.parse(segment.startedAt) - Date.parse(previous.endedAt);
          if (gap < 0) {
            addIssue(
              ctx,
              [...path, "startedAt"],
              "segment startedAt must be >= previous segment endedAt",
            );
          } else {
            waitedMs += gap;
          }
        }
      }

      durationMs += segment.durationMs;
      redactions += segment.redactions;
    });

    const last = record.segments[record.segments.length - 1];
    if (!last) {
      return;
    }

    if (record.startedAt !== first.startedAt) {
      addIssue(ctx, ["startedAt"], "startedAt must match the first segment");
    }
    if (record.endedAt !== last.endedAt) {
      addIssue(ctx, ["endedAt"], "endedAt must match the last segment");
    }
    if (record.durationMs !== durationMs) {
      addIssue(
        ctx,
        ["durationMs"],
        "durationMs must equal the sum of segment durations",
      );
    }
    if (record.waitedMs !== waitedMs) {
      addIssue(
        ctx,
        ["waitedMs"],
        "waitedMs must equal the sum of gaps between consecutive segments",
      );
    }
    if (record.status !== last.status) {
      addIssue(ctx, ["status"], "status must match the last segment");
    }
    if (record.hitlPaused !== last.hitlPaused) {
      addIssue(ctx, ["hitlPaused"], "hitlPaused must match the last segment");
    }
    if (!isDeepStrictEqual(record.usage, last.usage.accumulated)) {
      addIssue(
        ctx,
        ["usage"],
        "usage must match the last segment accumulated usage",
      );
    }
    if (!isDeepStrictEqual(record.tools, last.tools.accumulated)) {
      addIssue(
        ctx,
        ["tools"],
        "tools must match the last segment accumulated tools",
      );
    }
    if (record.redactions !== redactions) {
      addIssue(
        ctx,
        ["redactions"],
        "redactions must equal the sum of segment redactions",
      );
    }
  });
export type RunRecord = z.infer<typeof RunRecordSchema>;

/**
 * Persisted checkpoint shape. It intentionally contains only correlation ids,
 * timestamps, status/counters and model selection metadata: no previews,
 * prompts, tool arguments or tool results.
 */
export const PersistedTelemetryStateSchema = z.strictObject({
  schemaVersion: z.literal(RUN_TELEMETRY_SCHEMA_VERSION),
  runId: z.string().min(1),
  profileId: z.string().min(1),
  models: TelemetryModelsSchema,
  nextSegmentIndex: z.number().int().nonnegative(),
  usage: UsageCountersSchema,
  tools: ToolCountersSchema,
  currentSegmentId: z.string().min(1).optional(),
  currentSegmentIndex: z.number().int().nonnegative().optional(),
  lastSegmentStartedAt: z.string().datetime({ offset: true }).optional(),
  lastSegmentEndedAt: z.string().datetime({ offset: true }).optional(),
  lastSegmentStatus: RunStatusSchema.optional(),
});
export type PersistedTelemetryState = z.infer<
  typeof PersistedTelemetryStateSchema
>;

export function parseRunSegmentRecord(input: unknown): RunSegmentRecord {
  return RunSegmentRecordSchema.parse(input);
}

export function serializeRunSegmentRecord(input: unknown): string {
  return JSON.stringify(parseRunSegmentRecord(input));
}

export function parseRunRecord(input: unknown): RunRecord {
  return RunRecordSchema.parse(input);
}

export function serializeRunRecord(input: unknown): string {
  return JSON.stringify(parseRunRecord(input));
}
