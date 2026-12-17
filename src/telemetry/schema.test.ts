import { describe, expect, it } from "vitest";

import {
  AgentStepEventSchema,
  CancellationEventSchema,
  ErrorEventSchema,
  HitlInterruptEventSchema,
  HitlResumeEventSchema,
  LlmCallEventSchema,
  RunSegmentRecordSchema,
  TokenUsageSchema,
  ToolCallEventSchema,
  ToolFetchMetadataSchema,
  TranscriptionCallEventSchema,
  VisionCallEventSchema,
  parseRunSegmentRecord,
  serializeRunSegmentRecord,
} from "./schema.js";

const START = "2026-12-17T10:00:00.000Z";
const END = "2026-12-17T10:00:01.250Z";
const DURATION_MS = 1250;

const agentModel = {
  id: "deepseek-flash",
  provider: "openrouter",
  model: "deepseek/deepseek-v4.1-flash-1017",
};

function emptyUsage(overrides: Record<string, unknown> = {}) {
  return {
    llmCalls: 0,
    visionCalls: 0,
    transcriptionCalls: 0,
    ...overrides,
  };
}

function emptyTools(overrides: Record<string, unknown> = {}) {
  return {
    calls: 0,
    success: 0,
    error: 0,
    timeout: 0,
    cancelled: 0,
    byName: {},
    ...overrides,
  };
}

function baseRecord(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    runId: "run-1",
    segmentId: "segment-1",
    segmentIndex: 0,
    threadId: "thread-1",
    graphId: "agent",
    assistantId: "agent",
    profileId: "default",
    models: { agent: agentModel },
    status: "success",
    hitlPaused: false,
    startedAt: START,
    endedAt: END,
    durationMs: DURATION_MS,
    events: [],
    usage: {
      segment: emptyUsage(),
      accumulated: emptyUsage(),
    },
    tools: {
      segment: emptyTools(),
      accumulated: emptyTools(),
    },
    contentMode: "preview",
    previewLimit: 50,
    redactions: 0,
    input: {
      role: "user",
      chars: 11,
      text: "hello world",
      attachments: [],
    },
    ...overrides,
  };
}

function metadataRecord(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const record = baseRecord({
    contentMode: "metadata",
    input: { role: "user", chars: 11, attachments: [] },
    ...overrides,
  });
  return record;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function eventBase(overrides: Record<string, unknown> = {}) {
  return {
    at: START,
    durationMs: 10,
    status: "success",
    ...overrides,
  };
}

function previewEvents(): Record<string, unknown>[] {
  return [
    {
      type: "agent_step",
      ...eventBase(),
      step: 1,
      name: "agent",
      kind: "node",
      parentStep: undefined,
    },
    {
      type: "llm_call",
      ...eventBase(),
      role: "agent",
      provider: "openrouter",
      model: "deepseek/deepseek-v4.1-flash-1017",
      finishReason: "stop",
      streaming: false,
      requestMessageCount: 1,
      requestChars: 11,
      responseChars: 2,
      systemPromptLength: 100,
      systemPrompt: "[system prompt: 100 chars]",
      messages: [{ role: "user", content: "hello" }],
      response: "hi",
      toolCallNames: ["fetch_text"],
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cacheReadTokens: 2,
        cacheWriteTokens: 1,
        reasoningTokens: 3,
      },
    },
    {
      type: "tool_call",
      ...eventBase(),
      toolName: "fetch_text",
      callId: "call-1",
      argKeys: ["attachmentId"],
      args: '{"attachmentId":"a"}',
      resultChars: 100,
      result: "short preview",
      resultMetadata: {
        fetch: {
          kind: "text",
          format: "txt",
          mimeType: "text/plain",
          bytes: 128,
          truncated: false,
          extractedChars: 100,
          maxChars: 20000,
        },
      },
    },
    {
      type: "transcription_call",
      ...eventBase(),
      provider: "openrouter",
      model: "qwen/qwen3-asr-1.7b",
      format: "webm",
      language: "en",
      requestedLanguage: "en",
      audioDurationSeconds: 2.5,
      usage: { seconds: 2.5, totalTokens: 20 },
      textChars: 5,
      text: "hello",
    },
    {
      type: "vision_call",
      ...eventBase(),
      provider: "openrouter",
      model: "deepseek/deepseek-v4.1-flash-1017",
      taskChars: 4,
      task: "read",
      responseChars: 4,
      response: "text",
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    },
    {
      type: "hitl_interrupt",
      ...eventBase({ status: "interrupted" }),
      interruptId: "interrupt-1",
      toolName: "fetch_text",
      callId: "call-1",
      actionRequestNames: ["fetch_text"],
      actionRequests: [
        { name: "fetch_text", args: { attachmentId: "a" } },
      ],
    },
    {
      type: "hitl_resume",
      ...eventBase(),
      decisionTypes: ["approve"],
      resume: { decision: "approve" },
      editedAction: { name: "fetch_text", args: {} },
      resumeMessage: "approved",
      waitedMs: 100,
    },
    {
      type: "error",
      ...eventBase({ status: "error" }),
      source: "tool",
      name: "Error",
      code: "TOOL_ERROR",
      message: "failed safely",
    },
    {
      type: "cancellation",
      ...eventBase({ status: "cancelled" }),
      reason: "client_disconnected",
      message: "aborted",
    },
  ];
}

function metadataEvents(): Record<string, unknown>[] {
  return [
    {
      type: "llm_call",
      ...eventBase(),
      role: "agent",
      streaming: false,
      requestMessageCount: 1,
      requestChars: 11,
      responseChars: 2,
      systemPromptLength: 100,
    },
    {
      type: "tool_call",
      ...eventBase(),
      toolName: "fetch_text",
      callId: "call-1",
      argKeys: ["attachmentId"],
      resultChars: 100,
      resultMetadata: { fetch: { format: "txt", truncated: false } },
    },
    {
      type: "transcription_call",
      ...eventBase(),
      provider: "openrouter",
      model: "qwen/qwen3-asr-1.7b",
      language: "en",
      audioDurationSeconds: 2.5,
      usage: { seconds: 2.5, totalTokens: 20 },
      textChars: 5,
    },
    {
      type: "vision_call",
      ...eventBase(),
      provider: "openrouter",
      model: "deepseek/deepseek-v4.1-flash-1017",
      taskChars: 4,
      responseChars: 4,
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    },
    {
      type: "hitl_interrupt",
      ...eventBase({ status: "interrupted" }),
      actionRequestNames: ["fetch_text"],
    },
    {
      type: "hitl_resume",
      ...eventBase(),
      decisionTypes: ["edit"],
      waitedMs: 100,
    },
    {
      type: "error",
      ...eventBase({ status: "error" }),
      source: "model",
      code: "PROVIDER_ERROR",
    },
    {
      type: "cancellation",
      ...eventBase({ status: "cancelled" }),
      reason: "client_disconnected",
    },
  ];
}

describe("telemetry schema v1", () => {
  it("validates and serializes a preview record with all event types", () => {
    const record = baseRecord({ events: previewEvents() });
    const parsed = RunSegmentRecordSchema.parse(record);
    const line = serializeRunSegmentRecord(record);

    expect(line).not.toContain("\n");
    expect(parseRunSegmentRecord(JSON.parse(line))).toEqual(parsed);
    expect(JSON.parse(line)).toEqual(parsed);
  });

  it("validates metadata records without content fields", () => {
    const record = metadataRecord({ events: metadataEvents() });
    const parsed = RunSegmentRecordSchema.parse(record);
    expect(parsed.contentMode).toBe("metadata");
    expect(parsed.input?.text).toBeUndefined();
  });

  it("rejects content fields in metadata mode", () => {
    const contentCases: Array<[string, Record<string, unknown>]> = [
      [
        "input.text",
        metadataRecord({
          input: { role: "user", chars: 11, text: "hello", attachments: [] },
        }),
      ],
      [
        "llm_call.systemPrompt",
        metadataRecord({
          events: [
            {
              type: "llm_call",
              ...eventBase(),
              role: "agent",
              streaming: false,
              requestMessageCount: 1,
              requestChars: 0,
              responseChars: 0,
              systemPromptLength: 3,
              systemPrompt: "sys",
            },
          ],
        }),
      ],
      [
        "llm_call.messages",
        metadataRecord({
          events: [
            {
              type: "llm_call",
              ...eventBase(),
              role: "agent",
              streaming: false,
              requestMessageCount: 1,
              requestChars: 1,
              responseChars: 0,
              systemPromptLength: 0,
              messages: [{ role: "user", content: "x" }],
            },
          ],
        }),
      ],
      [
        "llm_call.response",
        metadataRecord({
          events: [
            {
              type: "llm_call",
              ...eventBase(),
              role: "agent",
              streaming: false,
              requestMessageCount: 1,
              requestChars: 0,
              responseChars: 1,
              systemPromptLength: 0,
              response: "y",
            },
          ],
        }),
      ],
      [
        "tool_call.args",
        metadataRecord({
          events: [
            {
              type: "tool_call",
              ...eventBase(),
              toolName: "fetch_text",
              args: "{}",
              resultChars: 0,
            },
          ],
        }),
      ],
      [
        "tool_call.result",
        metadataRecord({
          events: [
            {
              type: "tool_call",
              ...eventBase(),
              toolName: "fetch_text",
              resultChars: 1,
              result: "x",
            },
          ],
        }),
      ],
      [
        "transcription_call.text",
        metadataRecord({
          events: [
            {
              type: "transcription_call",
              ...eventBase(),
              textChars: 1,
              text: "x",
            },
          ],
        }),
      ],
      [
        "vision_call.task",
        metadataRecord({
          events: [
            {
              type: "vision_call",
              ...eventBase(),
              taskChars: 1,
              task: "x",
              responseChars: 0,
            },
          ],
        }),
      ],
      [
        "vision_call.response",
        metadataRecord({
          events: [
            {
              type: "vision_call",
              ...eventBase(),
              taskChars: 0,
              responseChars: 1,
              response: "x",
            },
          ],
        }),
      ],
      [
        "hitl_interrupt.actionRequests",
        metadataRecord({
          events: [
            {
              type: "hitl_interrupt",
              ...eventBase({ status: "interrupted" }),
              actionRequestNames: ["fetch_text"],
              actionRequests: [{ name: "fetch_text", args: {} }],
            },
          ],
        }),
      ],
      [
        "hitl_resume.resume",
        metadataRecord({
          events: [
            {
              type: "hitl_resume",
              ...eventBase(),
              decisionTypes: ["approve"],
              resume: { decision: "approve" },
            },
          ],
        }),
      ],
      [
        "hitl_resume.editedAction",
        metadataRecord({
          events: [
            {
              type: "hitl_resume",
              ...eventBase(),
              decisionTypes: ["edit"],
              editedAction: { name: "fetch_text", args: {} },
            },
          ],
        }),
      ],
      [
        "hitl_resume.resumeMessage",
        metadataRecord({
          events: [
            {
              type: "hitl_resume",
              ...eventBase(),
              decisionTypes: ["approve"],
              resumeMessage: "ok",
            },
          ],
        }),
      ],
      [
        "error.message",
        metadataRecord({
          events: [
            {
              type: "error",
              ...eventBase({ status: "error" }),
              source: "agent",
              message: "boom",
            },
          ],
        }),
      ],
      [
        "cancellation.message",
        metadataRecord({
          events: [
            {
              type: "cancellation",
              ...eventBase({ status: "cancelled" }),
              reason: "client",
              message: "aborted",
            },
          ],
        }),
      ],
      [
        "llm_call.errorMessage",
        metadataRecord({
          events: [
            {
              type: "llm_call",
              ...eventBase({ status: "error" }),
              role: "agent",
              streaming: false,
              requestMessageCount: 1,
              requestChars: 0,
              responseChars: 0,
              systemPromptLength: 0,
              errorMessage: "boom",
            },
          ],
        }),
      ],
    ];

    for (const [name, record] of contentCases) {
      const result = RunSegmentRecordSchema.safeParse(record);
      expect(result.success, name).toBe(false);
    }
  });

  it("rejects preview content longer than previewLimit", () => {
    const long = "x".repeat(51);
    const previewCases: Array<[string, Record<string, unknown>]> = [
      [
        "input.text",
        baseRecord({
          input: {
            role: "user",
            chars: 51,
            text: long,
            attachments: [],
          },
        }),
      ],
      [
        "llm_call.systemPrompt",
        baseRecord({
          events: [
            {
              type: "llm_call",
              ...eventBase(),
              role: "agent",
              streaming: false,
              requestMessageCount: 1,
              requestChars: 0,
              responseChars: 0,
              systemPromptLength: 51,
              systemPrompt: long,
            },
          ],
        }),
      ],
      [
        "llm_call.response",
        baseRecord({
          events: [
            {
              type: "llm_call",
              ...eventBase(),
              role: "agent",
              streaming: false,
              requestMessageCount: 1,
              requestChars: 0,
              responseChars: 51,
              systemPromptLength: 0,
              response: long,
            },
          ],
        }),
      ],
      [
        "tool_call.args",
        baseRecord({
          events: [
            {
              type: "tool_call",
              ...eventBase(),
              toolName: "fetch_text",
              args: long,
              resultChars: 0,
            },
          ],
        }),
      ],
      [
        "tool_call.result",
        baseRecord({
          events: [
            {
              type: "tool_call",
              ...eventBase(),
              toolName: "fetch_text",
              resultChars: 51,
              result: long,
            },
          ],
        }),
      ],
      [
        "transcription_call.text",
        baseRecord({
          events: [
            {
              type: "transcription_call",
              ...eventBase(),
              textChars: 51,
              text: long,
            },
          ],
        }),
      ],
      [
        "vision_call.response",
        baseRecord({
          events: [
            {
              type: "vision_call",
              ...eventBase(),
              taskChars: 0,
              responseChars: 51,
              response: long,
            },
          ],
        }),
      ],
      [
        "hitl_interrupt.actionRequests nested string",
        baseRecord({
          events: [
            {
              type: "hitl_interrupt",
              ...eventBase({ status: "interrupted" }),
              actionRequestNames: ["fetch_text"],
              actionRequests: [{ name: "fetch_text", args: { text: long } }],
            },
          ],
        }),
      ],
      [
        "hitl_resume.resume nested string",
        baseRecord({
          events: [
            {
              type: "hitl_resume",
              ...eventBase(),
              decisionTypes: ["edit"],
              resume: { note: long },
            },
          ],
        }),
      ],
      [
        "error.message",
        baseRecord({
          events: [
            {
              type: "error",
              ...eventBase({ status: "error" }),
              source: "agent",
              message: long,
            },
          ],
        }),
      ],
      [
        "cancellation.message",
        baseRecord({
          events: [
            {
              type: "cancellation",
              ...eventBase({ status: "cancelled" }),
              reason: "client",
              message: long,
            },
          ],
        }),
      ],
    ];

    for (const [name, record] of previewCases) {
      const result = RunSegmentRecordSchema.safeParse(record);
      expect(result.success, name).toBe(false);
    }
  });

  it("accepts full content mode without preview truncation", () => {
    const long = "x".repeat(1000);
    const record = baseRecord({
      contentMode: "full",
      previewLimit: 50,
      input: { role: "user", chars: 1000, text: long, attachments: [] },
      events: [
        {
          type: "llm_call",
          ...eventBase(),
          role: "agent",
          streaming: false,
          requestMessageCount: 1,
          requestChars: 1000,
          responseChars: 1000,
          systemPromptLength: 1000,
          systemPrompt: long,
          messages: [{ role: "user", content: long }],
          response: long,
        },
      ],
    });

    expect(RunSegmentRecordSchema.safeParse(record).success).toBe(true);
  });

  it("validates partial interrupted, error and cancelled records", () => {
    const interrupted = baseRecord({
      status: "interrupted",
      hitlPaused: true,
      events: [
        {
          type: "hitl_interrupt",
          ...eventBase({ status: "interrupted" }),
          actionRequestNames: ["fetch_text"],
        },
      ],
    });
    const errored = baseRecord({
      status: "error",
      events: [
        {
          type: "error",
          ...eventBase({ status: "error" }),
          source: "model",
          code: "PROVIDER_ERROR",
          message: "provider failed",
        },
      ],
    });
    const cancelled = baseRecord({
      status: "cancelled",
      events: [
        {
          type: "cancellation",
          ...eventBase({ status: "cancelled" }),
          reason: "client_disconnected",
        },
      ],
    });

    expect(RunSegmentRecordSchema.safeParse(interrupted).success).toBe(true);
    expect(RunSegmentRecordSchema.safeParse(errored).success).toBe(true);
    expect(RunSegmentRecordSchema.safeParse(cancelled).success).toBe(true);
  });

  it("enforces hitlPaused/status consistency", () => {
    expect(
      RunSegmentRecordSchema.safeParse(
        baseRecord({ status: "interrupted", hitlPaused: false }),
      ).success,
    ).toBe(false);
    expect(
      RunSegmentRecordSchema.safeParse(
        baseRecord({ status: "error", hitlPaused: true }),
      ).success,
    ).toBe(false);
  });

  it("enforces timestamp/duration consistency", () => {
    expect(
      RunSegmentRecordSchema.safeParse(
        baseRecord({ durationMs: DURATION_MS + 1 }),
      ).success,
    ).toBe(false);
    expect(
      RunSegmentRecordSchema.safeParse(
        baseRecord({
          endedAt: START,
          durationMs: 0,
        }),
      ).success,
    ).toBe(true);
    expect(
      RunSegmentRecordSchema.safeParse(
        baseRecord({
          startedAt: END,
          endedAt: START,
          durationMs: 0,
        }),
      ).success,
    ).toBe(false);
  });

  it("enforces segment input semantics and models.agent", () => {
    const withoutInput = baseRecord();
    delete withoutInput.input;
    expect(RunSegmentRecordSchema.safeParse(withoutInput).success).toBe(false);

    expect(
      RunSegmentRecordSchema.safeParse(
        baseRecord({
          segmentIndex: 1,
          input: { role: "user", chars: 1, text: "x", attachments: [] },
        }),
      ).success,
    ).toBe(false);
    expect(
      RunSegmentRecordSchema.safeParse({
        ...baseRecord(),
        models: {},
      }).success,
    ).toBe(false);

    expect(
      RunSegmentRecordSchema.safeParse(
        baseRecord({
          input: { role: "user", chars: 5, text: "hello!", attachments: [] },
        }),
      ).success,
    ).toBe(false);
  });

  it("validates event schemas and strictness", () => {
    const records = [
      {
        schema: AgentStepEventSchema,
        value: {
          type: "agent_step",
          ...eventBase(),
          step: 1,
          name: "agent",
          kind: "subagent",
        },
      },
      {
        schema: LlmCallEventSchema,
        value: {
          type: "llm_call",
          ...eventBase(),
          role: "agent",
          streaming: false,
          requestMessageCount: 0,
          requestChars: 0,
          responseChars: 0,
          systemPromptLength: 0,
        },
      },
      {
        schema: ToolCallEventSchema,
        value: {
          type: "tool_call",
          ...eventBase(),
          toolName: "fetch_text",
          resultChars: 0,
        },
      },
      {
        schema: TranscriptionCallEventSchema,
        value: {
          type: "transcription_call",
          ...eventBase(),
          textChars: 0,
        },
      },
      {
        schema: VisionCallEventSchema,
        value: {
          type: "vision_call",
          ...eventBase(),
          taskChars: 0,
          responseChars: 0,
        },
      },
      {
        schema: HitlInterruptEventSchema,
        value: {
          type: "hitl_interrupt",
          ...eventBase({ status: "interrupted" }),
          actionRequestNames: ["fetch_text"],
          actionRequests: [{ name: "fetch_text", args: { a: 1, b: [true, null] } }],
        },
      },
      {
        schema: HitlResumeEventSchema,
        value: {
          type: "hitl_resume",
          ...eventBase(),
          decisionTypes: ["approve", "edit", "reject"],
          resume: { decision: "approve" },
          editedAction: { name: "fetch_text", args: {} },
        },
      },
      {
        schema: ErrorEventSchema,
        value: {
          type: "error",
          ...eventBase({ status: "error" }),
          source: "interruption",
          message: "no",
        },
      },
      {
        schema: CancellationEventSchema,
        value: {
          type: "cancellation",
          ...eventBase({ status: "cancelled" }),
          reason: "client",
        },
      },
    ];

    for (const { schema, value } of records) {
      if (
        (value as { type: string }).type === "error" &&
        (value as { source: string }).source === "interruption"
      ) {
        expect(schema.safeParse(value).success).toBe(false);
        continue;
      }
      expect(schema.safeParse(value).success).toBe(true);
      expect(
        schema.safeParse({ ...value, extraField: "nope" }).success,
      ).toBe(false);
    }

    expect(
      TokenUsageSchema.safeParse({ inputTokens: Number.NaN }).success,
    ).toBe(false);
    expect(
      ToolFetchMetadataSchema.safeParse({ bytes: -1 }).success,
    ).toBe(false);
    expect(
      HitlInterruptEventSchema.safeParse({
        type: "hitl_interrupt",
        ...eventBase({ status: "interrupted" }),
        actionRequestNames: ["x"],
        actionRequests: [{ name: "x", extra: "nope" }],
      }).success,
    ).toBe(false);
    expect(
      HitlResumeEventSchema.safeParse({
        type: "hitl_resume",
        ...eventBase(),
        decisionTypes: ["maybe"],
      }).success,
    ).toBe(false);
  });

  it("rejects unknown fields and inconsistent counters", () => {
    expect(
      RunSegmentRecordSchema.safeParse({ ...baseRecord(), extra: true })
        .success,
    ).toBe(false);

    expect(
      RunSegmentRecordSchema.safeParse(
        baseRecord({
          usage: {
            segment: emptyUsage({ inputTokens: 10 }),
            accumulated: emptyUsage({ inputTokens: 5 }),
          },
        }),
      ).success,
    ).toBe(false);

    expect(
      RunSegmentRecordSchema.safeParse(
        baseRecord({
          usage: {
            segment: emptyUsage({ inputTokens: 10 }),
            accumulated: emptyUsage(),
          },
        }),
      ).success,
    ).toBe(false);

    expect(
      RunSegmentRecordSchema.safeParse(
        baseRecord({
          tools: {
            segment: emptyTools({
              calls: 2,
              byName: { fetch_text: { calls: 2, success: 2, error: 0, timeout: 0, cancelled: 0 } },
            }),
            accumulated: emptyTools({
              calls: 1,
              byName: { fetch_text: { calls: 1, success: 1, error: 0, timeout: 0, cancelled: 0 } },
            }),
          },
        }),
      ).success,
    ).toBe(false);
  });

  it("rejects preview records with missing error message", () => {
    const record = clone(
      baseRecord({
        status: "error",
        events: [
          {
            type: "error",
            ...eventBase({ status: "error" }),
            source: "agent",
          },
        ],
      }),
    );
    expect(RunSegmentRecordSchema.safeParse(record).success).toBe(false);
  });
});
