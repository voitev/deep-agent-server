import { describe, expect, it } from "vitest";

import { TelemetryCollector } from "./collector.js";
import { buildRunInput } from "./content.js";
import { allocateNewQuestionSegment } from "./contract.js";
import {
  REDACTED_BASE64,
  REDACTED_DATA_URI,
  REDACTED_VALUE,
  isSensitiveKey,
  redactSecrets,
  redactValueDeep,
} from "./redaction.js";
import {
  RunSegmentRecordSchema,
  type RunSegmentRecord,
  type TelemetryContentMode,
} from "./schema.js";

const agentModel = {
  id: "deepseek-flash",
  provider: "openrouter",
  model: "deepseek/deepseek-v4.1-flash-1017",
};

function makeCollector(options: {
  contentMode?: TelemetryContentMode;
  previewLimit?: number;
  clock?: { now: number };
  records?: RunSegmentRecord[];
}) {
  const clock = options.clock ?? { now: Date.parse("2026-12-17T12:00:00.000Z") };
  const allocation = allocateNewQuestionSegment(undefined, {
    profileId: "default",
    models: { agent: agentModel },
    startedAt: new Date(clock.now).toISOString(),
    runId: "run-redact",
    segmentId: "segment-redact",
  });
  const collector = new TelemetryCollector({
    threadId: "thread-redact",
    state: allocation.state,
    segment: allocation.segment,
    startedAtMs: clock.now,
    input: {
      role: "user",
      chars: 5,
      ...(options.contentMode === "metadata" ? {} : { text: "hello" }),
      attachments: [],
    },
    options: {
      contentMode: options.contentMode ?? "preview",
      previewLimit: options.previewLimit ?? 80,
      now: () => {
        clock.now += 10;
        return clock.now;
      },
      emit: (record) => {
        options.records?.push(record);
      },
    },
  });
  return { collector, clock };
}

describe("secret redaction (C4.2)", () => {
  it("redacts API keys, Bearer/Authorization, cookies, service tokens and query params", () => {
    const apiKeys = redactSecrets(
      "keys sk-or-v1-abcdef1234567890 and lsv2_pt_abcdef123456",
    );
    expect(apiKeys.value).not.toContain("sk-or-v1");
    expect(apiKeys.value).not.toContain("lsv2_pt");
    expect(apiKeys.value).toContain(REDACTED_VALUE);
    expect(apiKeys.count).toBe(2);

    const bearer = redactSecrets("Authorization: Bearer abc.def-123");
    expect(bearer.value).toBe("Authorization: [REDACTED]");
    expect(bearer.value).not.toContain("abc.def-123");
    expect(bearer.count).toBe(1);

    const standaloneBearer = redactSecrets("header Bearer token-123 ok");
    expect(standaloneBearer.value).toContain("Bearer [REDACTED]");
    expect(standaloneBearer.value).not.toContain("token-123");

    const cookie = redactSecrets("Cookie: session=abc; theme=dark");
    expect(cookie.value).toBe("Cookie: [REDACTED]");
    expect(cookie.value).not.toContain("session=abc");

    const serviceToken = redactSecrets(
      "x-agent-service-token: super-secret-token",
    );
    expect(serviceToken.value).toBe("x-agent-service-token: [REDACTED]");
    expect(serviceToken.value).not.toContain("super-secret-token");

    const query = redactSecrets(
      "https://example.com/x?api_key=abc&token=def&safe=1#frag",
    );
    expect(query.value).toContain("api_key=[REDACTED]");
    expect(query.value).toContain("token=[REDACTED]");
    expect(query.value).toContain("safe=1#frag");
    expect(query.value).not.toContain("abc");
    expect(query.value).not.toContain("def");
    expect(query.count).toBe(2);
  });

  it("redacts data URIs, long base64 blobs and sensitive key/value text", () => {
    const dataUri = redactSecrets("see data:image/png;base64,AAAA////");
    expect(dataUri.value).toBe(`see ${REDACTED_DATA_URI}`);
    expect(dataUri.value).not.toContain("AAAA");
    expect(dataUri.count).toBe(1);

    const longBase64 = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789".repeat(8);
    const base64 = redactSecrets(`blob ${longBase64} end`);
    expect(base64.value).toBe(`blob ${REDACTED_BASE64} end`);
    expect(base64.count).toBe(1);

    const repeatedText = "f".repeat(500);
    const notBase64 = redactSecrets(`normal ${repeatedText} text`);
    expect(notBase64.value).toBe(`normal ${repeatedText} text`);
    expect(notBase64.count).toBe(0);

    const keyValue = redactSecrets(
      '{"api_key":"secret-1","token":"secret-2","safe":"ok"}',
    );
    expect(keyValue.value).not.toContain("secret-1");
    expect(keyValue.value).not.toContain("secret-2");
    expect(keyValue.value).toContain('"safe":"ok"');
    expect(keyValue.count).toBe(2);
  });

  it("leaves ordinary text alone", () => {
    const result = redactSecrets("task-one sk-short normal text");
    expect(result).toEqual({
      value: "task-one sk-short normal text",
      count: 0,
    });
  });

  it("recursively redacts sensitive keys and string values", () => {
    const accumulator = { count: 0 };
    const redacted = redactValueDeep(
      {
        api_key: "secret-arg",
        headers: {
          Authorization: "Bearer nested-token",
          Cookie: "session=nested-cookie",
        },
        nested: { token: "nested-token-value" },
        notes: "Bearer string-token",
        safe: "ok",
      },
      accumulator,
    );

    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("secret-arg");
    expect(serialized).not.toContain("nested-token");
    expect(serialized).not.toContain("nested-cookie");
    expect(serialized).not.toContain("string-token");
    expect(serialized).toContain('"safe":"ok"');
    expect(accumulator.count).toBeGreaterThanOrEqual(4);
    expect(isSensitiveKey("X-Agent-Service-Token")).toBe(true);
    expect(isSensitiveKey("safe")).toBe(false);
  });

  it("redacts and truncates user input before writing", () => {
    const redactions = { count: 0 };
    const settings = {
      contentMode: "preview" as const,
      previewLimit: 30,
      sanitizeText: (value: string) => {
        const result = redactSecrets(value);
        redactions.count += result.count;
        return result.value;
      },
      onRedaction: (count: number) => {
        redactions.count += count;
      },
    };
    const raw =
      "my sk-or-v1-abcdef123456 key and a very long explanation text";
    const input = buildRunInput(
      [
        {
          _getType: () => "human",
          content: raw,
        },
      ],
      settings,
    );

    expect(input?.chars).toBe(raw.length);
    expect(input?.text).not.toContain("sk-or-v1");
    expect(input?.text).toContain(REDACTED_VALUE);
    expect(input?.text?.length).toBeLessThanOrEqual(30);
    expect(redactions.count).toBeGreaterThan(0);
  });
});

describe("content policy and collector redaction (C4.1, C4.2)", () => {
  function recordAllSensitiveEvents(
    contentMode: TelemetryContentMode,
    previewLimit: number,
  ): RunSegmentRecord {
    const records: RunSegmentRecord[] = [];
    const { collector, clock } = makeCollector({
      contentMode,
      previewLimit,
      records,
    });
    const start = clock.now;

    collector.recordLlmCall({
      role: "agent",
      provider: agentModel.provider,
      model: agentModel.model,
      startedAtMs: start,
      endedAtMs: start + 10,
      status: "success",
      streaming: false,
      messages: [
        {
          role: "user",
          content:
            "my key sk-or-v1-abcdef1234567890 and message text for preview",
        },
      ],
      systemPrompt:
        "system rules Authorization: Bearer system-secret-token",
      responseText:
        "lsv2_pt_abcdef1234567890 response body and more text after secret",
      usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
    });

    collector.recordToolCall({
      toolName: "fetch_text",
      callId: "call-1",
      startedAtMs: start,
      endedAtMs: start + 10,
      status: "success",
      args: {
        api_key: "tool-args-secret",
        authorization: "Bearer tool-bearer-secret",
        safe: "visible",
      },
      resultText:
        '{"token":"tool-result-secret","note":"data:image/png;base64,AAAA////","safe":true}',
    });

    collector.recordTranscriptionCall({
      provider: "openrouter",
      model: "qwen/qwen3-asr-1.7b",
      format: "webm",
      language: "en",
      usage: { seconds: 2, totalTokens: 10 },
      text: "transcript Bearer transcription-secret-token",
      startedAtMs: start,
      endedAtMs: start + 10,
      status: "success",
    });

    collector.recordVisionCall({
      provider: "openrouter",
      model: agentModel.model,
      task: "read image data:image/jpeg;base64,BBBB//// safely",
      responseText: "vision response lsv2_pt_vision1234567890",
      startedAtMs: start,
      endedAtMs: start + 10,
      status: "success",
    });

    collector.recordHitlInterrupt({
      interruptId: "int-1",
      toolName: "approval",
      callId: "call-2",
      actionRequests: [
        {
          name: "approval",
          args: {
            token: "hitl-token-secret",
            note: "sk-hitl1234567890",
            safe: "ok",
          },
        },
      ],
      atMs: start,
    });

    collector.recordHitlResume({
      decisionTypes: ["edit"],
      resumeValue: {
        decisions: [
          {
            type: "edit",
            editedAction: {
              api_key: "resume-secret-key",
              safe: "ok",
            },
          },
        ],
      },
      editedAction: {
        headers: { Cookie: "session=edit-secret-cookie" },
        safe: "ok",
      },
      resumeMessage: "Authorization: Bearer resume-secret-token",
      waitedMs: 100,
      atMs: start,
    });

    collector.recordError({
      source: "tool",
      code: "TOOL_ERROR",
      message: "Bearer error-secret-token failed",
      atMs: start,
    });

    collector.recordCancellation({
      reason: "client_disconnected",
      message: "Cookie: session=cancel-secret",
      atMs: start,
    });

    const status = collector.finalize("success", start + 10);
    expect(status).toBeDefined();
    const record = RunSegmentRecordSchema.parse(status);
    expect(records).toEqual([record]);
    return record;
  }

  it("keeps secrets, base64 data URIs and sensitive keys out of preview records", () => {
    const record = recordAllSensitiveEvents("preview", 60);
    const serialized = JSON.stringify(record);

    for (const secret of [
      "sk-or-v1-abcdef1234567890",
      "lsv2_pt_abcdef1234567890",
      "system-secret-token",
      "tool-args-secret",
      "tool-bearer-secret",
      "tool-result-secret",
      "AAAA////",
      "transcription-secret-token",
      "BBBB////",
      "lsv2_pt_vision1234567890",
      "hitl-token-secret",
      "sk-hitl1234567890",
      "resume-secret-key",
      "edit-secret-cookie",
      "resume-secret-token",
      "error-secret-token",
      "cancel-secret",
    ]) {
      expect(serialized, secret).not.toContain(secret);
    }
    expect(record.redactions).toBeGreaterThan(0);
    expect(serialized).toContain(REDACTED_VALUE);
    expect(serialized).toContain(REDACTED_DATA_URI);

    const llm = record.events.find((event) => event.type === "llm_call");
    if (llm?.type === "llm_call") {
      expect(llm.systemPrompt).toBe(
        `[system prompt: ${"system rules Authorization: Bearer system-secret-token".length} chars]`,
      );
      expect(llm.messages?.[0]?.content.length).toBeLessThanOrEqual(60);
      expect(llm.response?.length).toBeLessThanOrEqual(60);
    }
    const tool = record.events.find((event) => event.type === "tool_call");
    if (tool?.type === "tool_call") {
      expect(tool.args?.length).toBeLessThanOrEqual(60);
      expect(tool.result?.length).toBeLessThanOrEqual(60);
    }
  });

  it("redacts secrets in full mode without preview truncation", () => {
    const record = recordAllSensitiveEvents("full", 20);
    const serialized = JSON.stringify(record);

    expect(serialized).not.toContain("sk-or-v1-abcdef1234567890");
    expect(serialized).not.toContain("tool-args-secret");
    expect(serialized).not.toContain("AAAA////");
    expect(serialized).not.toContain("cancel-secret");
    expect(record.redactions).toBeGreaterThan(0);

    const llm = record.events.find(
      (event) => event.type === "llm_call",
    );
    if (llm?.type === "llm_call") {
      expect(llm.systemPrompt).toContain("system rules");
      expect(llm.systemPrompt).toContain(REDACTED_VALUE);
      expect(llm.systemPrompt).not.toContain("system-secret-token");
      expect(llm.response).toContain("and more text after secret");
      expect(llm.response).toContain(REDACTED_VALUE);
    }
    const tool = record.events.find((event) => event.type === "tool_call");
    if (tool?.type === "tool_call") {
      expect(tool.args).toContain('"safe":"visible"');
      expect(tool.args).toContain(REDACTED_VALUE);
    }
  });

  it("omits all content fields in metadata mode without leaking secrets", () => {
    const records: RunSegmentRecord[] = [];
    const { collector, clock } = makeCollector({
      contentMode: "metadata",
      previewLimit: 20,
      records,
    });
    const start = clock.now;
    collector.recordLlmCall({
      role: "agent",
      startedAtMs: start,
      endedAtMs: start + 5,
      status: "success",
      streaming: false,
      messages: [{ role: "user", content: "sk-or-v1-abcdef1234567890" }],
      systemPrompt: "Authorization: Bearer system-secret-token",
      responseText: "lsv2_pt_abcdef1234567890",
    });
    collector.recordToolCall({
      toolName: "fetch_text",
      startedAtMs: start,
      endedAtMs: start + 5,
      status: "success",
      args: { token: "tool-secret-token" },
      resultText: "Bearer tool-result-secret",
    });
    const record = RunSegmentRecordSchema.parse(
      collector.finalize("success", start + 5),
    );
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("sk-or-v1");
    expect(serialized).not.toContain("lsv2_pt");
    expect(serialized).not.toContain("system-secret-token");
    expect(serialized).not.toContain("tool-secret-token");
    expect(serialized).not.toContain("tool-result-secret");
    const llm = record.events.find((event) => event.type === "llm_call");
    if (llm?.type === "llm_call") {
      expect(llm.messages).toBeUndefined();
      expect(llm.response).toBeUndefined();
      expect(llm.systemPrompt).toBeUndefined();
    }
  });
});
