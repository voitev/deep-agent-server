import { describe, expect, it, vi } from "vitest";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

import { TranscriptionError } from "../tools/ports.js";
import type { Transcriber } from "../tools/ports.js";
import { TelemetryCollector, TelemetryRegistry } from "./collector.js";
import {
  allocateNewQuestionSegment,
  createEmptyToolCounters,
  createEmptyUsageCounters,
} from "./contract.js";
import {
  tokenUsageFromMetadata,
} from "./content.js";
import {
  transcribeWithTelemetry,
  wrapVisionModelForTelemetry,
} from "./instrumentation.js";
import { RunSegmentRecordSchema, type RunSegmentRecord } from "./schema.js";

const agentModel = {
  id: "deepseek-flash",
  provider: "openrouter",
  model: "deepseek/deepseek-v4.1-flash-1017",
};
const visionModel = {
  id: "vision-model",
  provider: "openrouter",
  model: "deepseek/deepseek-v4.1-flash-1017",
};
const transcriptionModel = {
  id: "qwen3-asr",
  provider: "openrouter",
  model: "qwen/qwen3-asr-1.7b",
};

function createClock(initial = Date.parse("2026-12-17T10:00:00.000Z")) {
  return {
    now: initial,
    advance(ms: number) {
      this.now += ms;
    },
  };
}

function setupCollector(options: {
  threadId: string;
  clock: ReturnType<typeof createClock>;
  records: RunSegmentRecord[];
  previewLimit?: number;
}) {
  const registry = new TelemetryRegistry();
  const allocation = allocateNewQuestionSegment(undefined, {
    profileId: "default",
    models: {
      agent: agentModel,
      vision: visionModel,
      transcription: transcriptionModel,
    },
    startedAt: new Date(options.clock.now).toISOString(),
    runId: "run-1",
    segmentId: "segment-1",
  });
  const collector = new TelemetryCollector({
    threadId: options.threadId,
    state: allocation.state,
    segment: allocation.segment,
    startedAtMs: options.clock.now,
    input: { role: "user", chars: 1, text: "x", attachments: [] },
    options: {
      contentMode: "preview",
      previewLimit: options.previewLimit ?? 40,
      now: () => options.clock.now,
      emit: (record) => {
        options.records.push(record);
      },
    },
  });
  registry.register(options.threadId, collector);
  return { registry, collector };
}

function fakeVisionModel(
  invoke: (input: unknown, options?: unknown) => Promise<unknown>,
): BaseChatModel {
  return { invoke } as unknown as BaseChatModel;
}

describe("telemetry instrumentation (C2.1, C2.3)", () => {
  it("records vision calls, usage, and task/response previews", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const { registry, collector } = setupCollector({
      threadId: "thread-vision",
      clock,
      records,
      previewLimit: 30,
    });
    const runtime = { configurable: { thread_id: "thread-vision" } };
    const invoke = vi.fn(async () => {
      clock.advance(25);
      return new AIMessage({
        content: "The sign reads EXIT.",
        usage_metadata: {
          input_tokens: 5,
          output_tokens: 3,
          total_tokens: 8,
          input_token_details: { cache_read: 1 },
          output_token_details: { reasoning: 2 },
        },
        response_metadata: { finish_reason: "stop" },
      });
    });
    const model = fakeVisionModel(invoke);
    const wrapped = wrapVisionModelForTelemetry(model, {
      runtime,
      provider: visionModel.provider,
      model: visionModel.model,
      registry,
    });

    const messages = [
      new HumanMessage({
        content: [
          { type: "text", text: 'Read the sign in this image carefully: "EXIT"' },
          {
            type: "image_url",
            image_url: { url: "data:image/jpeg;base64,AAAA" },
          },
        ],
      }),
    ];
    const response = await wrapped.invoke(messages);
    expect(response).toBeInstanceOf(AIMessage);
    expect(invoke).toHaveBeenCalledWith(messages, undefined);
    expect(records).toHaveLength(0);

    const record = RunSegmentRecordSchema.parse(
      collector.finalize("success", clock.now),
    );
    const visionEvent = record.events.find((event) => event.type === "vision_call");
    expect(visionEvent).toMatchObject({
      type: "vision_call",
      provider: visionModel.provider,
      model: visionModel.model,
      status: "success",
      taskChars: 'Read the sign in this image carefully: "EXIT"'.length,
      responseChars: "The sign reads EXIT.".length,
      usage: {
        inputTokens: 5,
        outputTokens: 3,
        totalTokens: 8,
        cacheReadTokens: 1,
        reasoningTokens: 2,
      },
    });
    if (visionEvent?.type === "vision_call") {
      expect(visionEvent.task?.length).toBeLessThanOrEqual(30);
      expect(visionEvent.task).not.toContain("base64");
      expect(visionEvent.response).toBe("The sign reads EXIT.");
    }
    expect(record.usage.segment).toMatchObject({
      visionCalls: 1,
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8,
      cacheReadTokens: 1,
      reasoningTokens: 2,
    });
  });

  it("records vision errors without swallowing them", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const { registry, collector } = setupCollector({
      threadId: "thread-vision-error",
      clock,
      records,
    });
    const runtime = { configurable: { thread_id: "thread-vision-error" } };
    const error = new Error("vision provider failed");
    const model = fakeVisionModel(async () => {
      clock.advance(15);
      throw error;
    });
    const wrapped = wrapVisionModelForTelemetry(model, {
      runtime,
      provider: visionModel.provider,
      model: visionModel.model,
      registry,
    });

    await expect(wrapped.invoke([new HumanMessage("inspect")])).rejects.toBe(
      error,
    );
    const record = RunSegmentRecordSchema.parse(
      collector.finalize("error", clock.now),
    );
    expect(record.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "vision_call",
          status: "error",
          errorMessage: "vision provider failed",
        }),
        expect.objectContaining({
          type: "error",
          source: "vision",
          message: "vision provider failed",
        }),
      ]),
    );
    expect(record.usage.segment.visionCalls).toBe(1);
  });

  it("records transcription usage before the tool drops it", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const { registry, collector } = setupCollector({
      threadId: "thread-transcription",
      clock,
      records,
      previewLimit: 12,
    });
    const runtime = { configurable: { thread_id: "thread-transcription" } };
    const result = {
      text: "hello transcript from audio",
      language: "en",
      durationSeconds: 2.5,
      model: transcriptionModel.model,
      usage: { seconds: 2.5, cost: 0.01, totalTokens: 30 },
    };
    const transcriber: Transcriber = vi.fn(async () => {
      clock.advance(50);
      return result;
    });

    const returned = await transcribeWithTelemetry({
      transcriber,
      input: {
        audio: Buffer.from([1, 2, 3]),
        format: "webm",
        language: "en",
      },
      runtime,
      provider: transcriptionModel.provider,
      model: transcriptionModel.model,
      registry,
    });

    expect(returned).toBe(result);
    expect(transcriber).toHaveBeenCalledTimes(1);
    const record = RunSegmentRecordSchema.parse(
      collector.finalize("success", clock.now),
    );
    const event = record.events.find(
      (candidate) => candidate.type === "transcription_call",
    );
    expect(event).toMatchObject({
      type: "transcription_call",
      provider: transcriptionModel.provider,
      model: transcriptionModel.model,
      format: "webm",
      language: "en",
      requestedLanguage: "en",
      audioDurationSeconds: 2.5,
      usage: { seconds: 2.5, totalTokens: 30 },
      textChars: result.text.length,
      status: "success",
    });
    if (event?.type === "transcription_call") {
      expect(event.text?.length).toBeLessThanOrEqual(12);
      expect(event.text).toBe(result.text.slice(0, 12));
    }
    expect(record.usage.segment).toMatchObject({
      transcriptionCalls: 1,
      transcriptionSeconds: 2.5,
      transcriptionTokens: 30,
    });
    expect(record.usage.segment).not.toHaveProperty("cost");
  });

  it("records transcription timeouts and rethrows the same error", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const { registry, collector } = setupCollector({
      threadId: "thread-transcription-timeout",
      clock,
      records,
    });
    const runtime = {
      configurable: { thread_id: "thread-transcription-timeout" },
    };
    const error = new TranscriptionError(
      "TIMEOUT",
      "Audio transcription timed out after 100 ms.",
    );
    const transcriber: Transcriber = async () => {
      clock.advance(100);
      throw error;
    };

    await expect(
      transcribeWithTelemetry({
        transcriber,
        input: { audio: Buffer.from([1]), format: "webm" },
        runtime,
        provider: transcriptionModel.provider,
        model: transcriptionModel.model,
        registry,
      }),
    ).rejects.toBe(error);

    const record = RunSegmentRecordSchema.parse(
      collector.finalize("success", clock.now),
    );
    expect(record.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "transcription_call",
          status: "timeout",
          errorCode: "TIMEOUT",
          errorMessage: "Audio transcription timed out after 100 ",
        }),
        expect.objectContaining({
          type: "error",
          source: "transcription",
          status: "timeout",
          code: "TIMEOUT",
        }),
      ]),
    );
    expect(record.usage.segment.transcriptionCalls).toBe(1);
    expect(record.usage.segment.transcriptionSeconds).toBeUndefined();
  });

  it("is a no-op when no active segment exists", async () => {
    const registry = new TelemetryRegistry();
    const transcriber: Transcriber = vi.fn(async () => ({
      text: "ok",
      model: transcriptionModel.model,
    }));
    const result = await transcribeWithTelemetry({
      transcriber,
      input: { audio: Buffer.from([1]), format: "webm" },
      runtime: { configurable: { thread_id: "missing-thread" } },
      registry,
    });
    expect(result.text).toBe("ok");
    expect(transcriber).toHaveBeenCalledTimes(1);

    const model = fakeVisionModel(async () => new AIMessage("ok"));
    const wrapped = wrapVisionModelForTelemetry(model, {
      runtime: { configurable: { thread_id: "missing-thread" } },
      registry,
    });
    expect(wrapped).toBe(model);
  });

  it("maps LangChain usage metadata without inventing missing fields", () => {
    expect(tokenUsageFromMetadata(undefined)).toBeUndefined();
    expect(tokenUsageFromMetadata({})).toBeUndefined();
    expect(
      tokenUsageFromMetadata({
        input_tokens: 7,
        output_tokens: 2,
        total_tokens: 9,
        input_token_details: { cache_creation: 4 },
        output_token_details: { reasoning: 1 },
      }),
    ).toEqual({
      inputTokens: 7,
      outputTokens: 2,
      totalTokens: 9,
      cacheWriteTokens: 4,
      reasoningTokens: 1,
    });
  });

  it("keeps empty counters independent from collector state", () => {
    const usage = createEmptyUsageCounters({ llmCalls: 2 });
    const tools = createEmptyToolCounters({ calls: 1 });
    expect(usage).toEqual({
      llmCalls: 2,
      visionCalls: 0,
      transcriptionCalls: 0,
    });
    expect(tools).toEqual({
      calls: 1,
      success: 0,
      error: 0,
      timeout: 0,
      cancelled: 0,
      byName: {},
    });
  });
});
