import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { tool } from "@langchain/core/tools";
import { createMiddleware } from "langchain";
import { createDeepAgent } from "deepagents";
import {
  Command,
  StateSchema,
  interrupt,
  isInterrupted,
} from "@langchain/langgraph";
import { MemorySaver } from "@langchain/langgraph-checkpoint";

import { createTelemetryMiddleware } from "./telemetry.js";
import { groupRunSegments } from "../telemetry/contract.js";
import { TelemetryRegistry } from "../telemetry/collector.js";
import {
  PersistedTelemetryStateSchema,
  RunSegmentRecordSchema,
  type RunSegmentRecord,
  type TelemetryModels,
} from "../telemetry/schema.js";

const agentModel = {
  id: "deepseek-flash",
  provider: "openrouter",
  model: "deepseek/deepseek-v4.1-flash-1017",
};

const TestProfileState = new StateSchema({
  profileId: z.string().optional(),
  resolvedModels: z
    .object({
      agent: z.object({
        id: z.string(),
        provider: z.string(),
        model: z.string(),
      }),
      vision: z
        .object({ id: z.string(), provider: z.string(), model: z.string() })
        .optional(),
      transcription: z
        .object({ id: z.string(), provider: z.string(), model: z.string() })
        .optional(),
    })
    .optional(),
});

function createProfileMiddleware(models: TelemetryModels = { agent: agentModel }) {
  return createMiddleware({
    name: "testProfile",
    stateSchema: TestProfileState,
    beforeAgent: async () => ({
      profileId: "default",
      resolvedModels: models,
    }),
  });
}

class ScriptedChatModel extends BaseChatModel {
  constructor(
    private readonly script: (
      messages: BaseMessage[],
      options?: Record<string, unknown>,
    ) => AIMessage | Promise<AIMessage>,
  ) {
    super({});
  }

  _llmType() {
    return "scripted";
  }

  bindTools() {
    return this;
  }

  async _generate(
    messages: BaseMessage[],
    options?: Record<string, unknown>,
  ) {
    const message = await this.script(messages, options);
    return {
      generations: [
        {
          text: typeof message.content === "string" ? message.content : "",
          message,
        },
      ],
    };
  }
}

function usageMessage(
  content: string,
  options: {
    input?: number;
    output?: number;
    total?: number;
    finishReason?: string;
  } = {},
) {
  const input = options.input ?? 10;
  const output = options.output ?? 5;
  return new AIMessage({
    content,
    usage_metadata: {
      input_tokens: input,
      output_tokens: output,
      total_tokens: options.total ?? input + output,
      input_token_details: { cache_read: 2 },
      output_token_details: { reasoning: 1 },
    },
    response_metadata: { finish_reason: options.finishReason ?? "stop" },
  });
}

function toolCallMessage(
  name: string,
  args: Record<string, unknown>,
  id: string,
) {
  return new AIMessage({
    content: "",
    tool_calls: [{ name, args, id, type: "tool_call" }],
    usage_metadata: {
      input_tokens: 12,
      output_tokens: 3,
      total_tokens: 15,
    },
    response_metadata: { finish_reason: "tool_calls" },
  });
}

function createClock(initial = Date.parse("2026-12-17T10:00:00.000Z")) {
  return {
    now: initial,
    advance(ms: number) {
      this.now += ms;
    },
  };
}

function buildAgent(options: {
  model: BaseChatModel;
  tools: readonly unknown[];
  clock: ReturnType<typeof createClock>;
  records: RunSegmentRecord[];
  registry?: TelemetryRegistry;
  contentMode?: "metadata" | "preview" | "full";
  previewLimit?: number;
  emit?: (record: RunSegmentRecord) => void | Promise<void>;
}) {
  return createDeepAgent({
    model: options.model,
    tools: options.tools as never,
    systemPrompt: "Test agent",
    middleware: [
      createProfileMiddleware(),
      createTelemetryMiddleware({
        contentMode: options.contentMode ?? "preview",
        previewLimit: options.previewLimit ?? 400,
        registry: options.registry ?? new TelemetryRegistry(),
        now: () => options.clock.now,
        emit:
          options.emit ??
          ((record) => {
            options.records.push(record);
          }),
      }),
    ],
    checkpointer: new MemorySaver(),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("telemetry middleware collection (C2)", () => {
  it("collects LLM usage, tool metadata, input and persisted counters for a normal run", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const registry = new TelemetryRegistry();
    let modelCalls = 0;
    let toolCalls = 0;

    const fetchText = tool(
      async (input) => {
        toolCalls += 1;
        clock.advance(40);
        return JSON.stringify({
          ok: true,
          kind: "text",
          format: "txt",
          mimeType: "text/plain",
          bytes: 11,
          text: `text:${input.attachmentId}`,
          truncated: false,
          chars: 20,
        });
      },
      {
        name: "fetch_text",
        description: "read text",
        schema: z.object({ attachmentId: z.string() }),
      },
    );

    const model = new ScriptedChatModel((messages) => {
      modelCalls += 1;
      clock.advance(100);
      const last = messages.at(-1);
      if (last && last._getType() === "tool") {
        return usageMessage("final answer", {
          input: 20,
          output: 7,
          finishReason: "stop",
        });
      }
      return toolCallMessage(
        "fetch_text",
        { attachmentId: "attachment-1" },
        "call-1",
      );
    });

    const agent = buildAgent({
      model,
      tools: [fetchText],
      clock,
      records,
      registry,
      previewLimit: 30,
    });

    const result = await agent.invoke(
      {
        messages: [
          {
            role: "user",
            content:
              "hello markdown [[CHAT_ATTACHMENTS]]" +
              JSON.stringify({
                attachments: [
                  {
                    id: "11111111-1111-1111-1111-111111111111",
                    kind: "text",
                    filename: "note.md",
                    mimeType: "text/markdown",
                    size: 42,
                    url: "/api/files/11111111-1111-1111-1111-111111111111",
                    fetchUrl:
                      "http://127.0.0.1:3000/api/files/11111111-1111-1111-1111-111111111111",
                    createdAt: "2026-12-17T10:00:00.000Z",
                  },
                ],
              }) +
              "[[/CHAT_ATTACHMENTS]]",
          },
        ],
      },
      { configurable: { thread_id: "thread-normal" } },
    );

    expect(result.messages.at(-1)?.content).toBe("final answer");
    expect(modelCalls).toBe(2);
    expect(toolCalls).toBe(1);
    expect(records).toHaveLength(1);
    const record = RunSegmentRecordSchema.parse(records[0]);

    expect(record.status).toBe("success");
    expect(record.hitlPaused).toBe(false);
    expect(record.runId).toBeTruthy();
    expect(record.segmentIndex).toBe(0);
    expect(record.input).toEqual({
      role: "user",
      chars: 14,
      text: "hello markdown",
      attachments: [
        {
          id: "11111111-1111-1111-1111-111111111111",
          kind: "text",
          filename: "note.md",
          mimeType: "text/markdown",
          size: 42,
        },
      ],
    });

    const llmEvents = record.events.filter((event) => event.type === "llm_call");
    expect(llmEvents).toHaveLength(2);
    expect(llmEvents[0]).toMatchObject({
      role: "agent",
      provider: "openrouter",
      model: agentModel.model,
      finishReason: "tool_calls",
      streaming: false,
      systemPromptLength: "Test agent".length,
      usage: {
        inputTokens: 12,
        outputTokens: 3,
        totalTokens: 15,
      },
    });
    expect(llmEvents[1]).toMatchObject({
      finishReason: "stop",
      response: "final answer",
      usage: {
        inputTokens: 20,
        outputTokens: 7,
        totalTokens: 27,
        cacheReadTokens: 2,
        reasoningTokens: 1,
      },
    });
    expect(llmEvents[0]?.messages?.length).toBe(1);

    const toolEvent = record.events.find((event) => event.type === "tool_call");
    expect(toolEvent).toMatchObject({
      toolName: "fetch_text",
      callId: "call-1",
      status: "success",
      argKeys: ["attachmentId"],
      resultChars: JSON.stringify({
        ok: true,
        kind: "text",
        format: "txt",
        mimeType: "text/plain",
        bytes: 11,
        text: "text:attachment-1",
        truncated: false,
        chars: 20,
      }).length,
      resultMetadata: {
        fetch: {
          kind: "text",
          format: "txt",
          mimeType: "text/plain",
          bytes: 11,
          truncated: false,
          extractedChars: 20,
        },
      },
    });
    if (toolEvent?.type === "tool_call") {
      expect(toolEvent.args?.length).toBeLessThanOrEqual(30);
      expect(toolEvent.result?.length).toBeLessThanOrEqual(30);
    }

    expect(record.usage).toEqual({
      segment: {
        inputTokens: 32,
        outputTokens: 10,
        totalTokens: 42,
        cacheReadTokens: 2,
        reasoningTokens: 1,
        llmCalls: 2,
        visionCalls: 0,
        transcriptionCalls: 0,
      },
      accumulated: {
        inputTokens: 32,
        outputTokens: 10,
        totalTokens: 42,
        cacheReadTokens: 2,
        reasoningTokens: 1,
        llmCalls: 2,
        visionCalls: 0,
        transcriptionCalls: 0,
      },
    });
    expect(record.tools.segment).toMatchObject({
      calls: 1,
      success: 1,
      error: 0,
      timeout: 0,
      byName: {
        fetch_text: { calls: 1, success: 1, error: 0, timeout: 0, cancelled: 0 },
      },
    });
    expect(record.events.filter((event) => event.type === "agent_step")).toHaveLength(2);

    const state = (await agent.getState({
      configurable: { thread_id: "thread-normal" },
    })) as unknown as { values: Record<string, unknown> };
    const persisted = PersistedTelemetryStateSchema.parse(
      state.values.telemetryState,
    );
    expect(persisted.runId).toBe(record.runId);
    expect(persisted.lastSegmentStatus).toBe("success");
    expect(persisted.usage).toEqual(record.usage.accumulated);
    expect(persisted.nextSegmentIndex).toBe(1);
    expect(JSON.stringify(persisted)).not.toContain("final answer");
    expect(JSON.stringify(persisted)).not.toContain("note.md");
    expect(JSON.stringify(persisted)).not.toContain("attachment-1");
    expect(JSON.stringify(persisted)).not.toContain("hello markdown");
  });

  it("starts a new runId on a new question in the same thread", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const model = new ScriptedChatModel((messages) => {
      clock.advance(50);
      const humans = messages.filter((message) => message._getType() === "human");
      return usageMessage(`answer:${String(humans.at(-1)?.content)}`);
    });
    const agent = buildAgent({ model, tools: [], clock, records });

    await agent.invoke(
      { messages: [{ role: "user", content: "first" }] },
      { configurable: { thread_id: "thread-follow" } },
    );
    clock.advance(1000);
    await agent.invoke(
      { messages: [{ role: "user", content: "second" }] },
      { configurable: { thread_id: "thread-follow" } },
    );

    expect(records).toHaveLength(2);
    expect(records[0].runId).not.toBe(records[1].runId);
    expect(records[0].segmentIndex).toBe(0);
    expect(records[1].segmentIndex).toBe(0);
    expect(records[1].input?.text).toBe("second");
    expect(records[1].usage.accumulated.llmCalls).toBe(1);
  });

  it("collects HITL interrupt and resume as two segments of one logical run", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const registry = new TelemetryRegistry();

    const approval = tool(
      async (input) => {
        clock.advance(20);
        const answer = interrupt({
          actionRequests: [
            {
              name: "approval",
              args: { action: input.action, note: "x".repeat(60) },
              description: "Confirm deploy",
            },
          ],
          reviewConfigs: [
            {
              actionName: "approval",
              allowedDecisions: ["approve", "edit", "reject"],
            },
          ],
        });
        clock.advance(30);
        return `approved:${JSON.stringify(answer)}`;
      },
      {
        name: "approval",
        description: "ask for approval",
        schema: z.object({ action: z.string() }),
      },
    );

    const model = new ScriptedChatModel((messages) => {
      clock.advance(100);
      const last = messages.at(-1);
      if (last && last._getType() === "tool") {
        return usageMessage("resumed final", { input: 20, output: 5 });
      }
      return toolCallMessage("approval", { action: "deploy" }, "call-approval");
    });

    const agent = buildAgent({
      model,
      tools: [approval],
      clock,
      records,
      registry,
      previewLimit: 40,
    });

    const config = { configurable: { thread_id: "thread-hitl" } };
    const first = await agent.invoke(
      { messages: [{ role: "user", content: "please approve" }] },
      config,
    );
    expect(isInterrupted(first)).toBe(true);
    expect(records).toHaveLength(1);
    const interrupted = RunSegmentRecordSchema.parse(records[0]);
    expect(interrupted).toMatchObject({
      status: "interrupted",
      hitlPaused: true,
      segmentIndex: 0,
    });
    expect(interrupted.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_call",
          toolName: "approval",
          status: "interrupted",
        }),
        expect.objectContaining({
          type: "hitl_interrupt",
          interruptId: expect.any(String),
          toolName: "approval",
          actionRequestNames: ["approval"],
        }),
      ]),
    );
    const interruptEvent = interrupted.events.find(
      (event) => event.type === "hitl_interrupt",
    );
    if (interruptEvent?.type === "hitl_interrupt") {
      expect(interruptEvent.actionRequests?.[0]?.name).toBe("approval");
      const args = interruptEvent.actionRequests?.[0]?.args as
        | { note?: string }
        | undefined;
      expect(args?.note?.length).toBeLessThanOrEqual(40);
    }
    expect(interrupted.tools.segment).toMatchObject({
      calls: 1,
      success: 0,
      error: 0,
    });
    const pausedState = (await agent.getState(config)) as unknown as {
      values: Record<string, unknown>;
    };
    const pausedPersisted = PersistedTelemetryStateSchema.parse(
      pausedState.values.telemetryState,
    );
    const pausedJson = JSON.stringify(pausedPersisted);
    expect(pausedJson).not.toContain("please approve");
    expect(pausedJson).not.toContain("deploy");
    expect(pausedJson).not.toContain("actionRequests");

    clock.advance(5000);
    const resumed = await agent.invoke(
      new Command({
        resume: {
          decisions: [
            {
              type: "edit",
              editedAction: {
                name: "approval",
                args: { action: "deploy-edited" },
              },
              message: "edited by user",
            },
          ],
        },
      }),
      config,
    );
    expect(String(resumed.messages.at(-1)?.content)).toContain("resumed final");
    expect(records).toHaveLength(2);

    const resumedRecord = RunSegmentRecordSchema.parse(records[1]);
    expect(resumedRecord.runId).toBe(interrupted.runId);
    expect(resumedRecord.segmentIndex).toBe(1);
    expect(resumedRecord.segmentId).not.toBe(interrupted.segmentId);
    expect(resumedRecord.status).toBe("success");
    expect(resumedRecord.input).toBeUndefined();
    expect(resumedRecord.usage.accumulated.inputTokens).toBe(32);
    expect(resumedRecord.usage.segment.inputTokens).toBe(20);

    const resumeEvent = resumedRecord.events.find(
      (event) => event.type === "hitl_resume",
    );
    expect(resumeEvent).toMatchObject({
      type: "hitl_resume",
      decisionTypes: ["edit"],
      editedAction: { name: "approval", args: { action: "deploy-edited" } },
      resumeMessage: "edited by user",
      waitedMs: 5000,
    });

    const resumedState = (await agent.getState(config)) as unknown as {
      values: Record<string, unknown>;
    };
    const resumedPersisted = PersistedTelemetryStateSchema.parse(
      resumedState.values.telemetryState,
    );
    const resumedPersistedJson = JSON.stringify(resumedPersisted);
    expect(resumedPersisted.runId).toBe(interrupted.runId);
    expect(resumedPersisted.lastSegmentStatus).toBe("success");
    expect(resumedPersistedJson).not.toContain("deploy-edited");
    expect(resumedPersistedJson).not.toContain("edited by user");
    expect(resumedPersistedJson).not.toContain("approved:");

    const run = groupRunSegments(records)[0];
    expect(run.runId).toBe(interrupted.runId);
    expect(run.status).toBe("success");
    expect(run.segments).toHaveLength(2);
    expect(run.durationMs).toBe(
      interrupted.durationMs + resumedRecord.durationMs,
    );
    expect(run.waitedMs).toBe(5000);
  });

  it("records a partial error record when a tool throws and does not mask the error", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const boom = tool(
      async () => {
        throw new Error("boom");
      },
      { name: "boom", description: "throw", schema: z.object({}) },
    );
    const model = new ScriptedChatModel((messages) => {
      clock.advance(50);
      const last = messages.at(-1);
      return last && last._getType() === "tool"
        ? usageMessage("unreachable")
        : toolCallMessage("boom", {}, "call-boom");
    });
    const agent = buildAgent({ model, tools: [boom], clock, records });

    await expect(
      agent.invoke(
        { messages: [{ role: "user", content: "boom" }] },
        { configurable: { thread_id: "thread-tool-error" } },
      ),
    ).rejects.toThrow("boom");

    expect(records).toHaveLength(1);
    const record = RunSegmentRecordSchema.parse(records[0]);
    expect(record.status).toBe("error");
    expect(record.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_call",
          toolName: "boom",
          status: "error",
          errorMessage: "boom",
        }),
        expect.objectContaining({
          type: "error",
          source: "tool",
          message: "boom",
        }),
      ]),
    );
    expect(record.tools.segment).toMatchObject({ calls: 1, error: 1 });
  });

  it("records JSON tool timeouts without failing the run", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const fetchAudio = tool(
      async () => {
        clock.advance(100);
        return JSON.stringify({
          ok: false,
          kind: "audio",
          error: { code: "TIMEOUT", message: "Audio timed out." },
        });
      },
      {
        name: "fetch_audio",
        description: "audio",
        schema: z.object({}),
      },
    );
    const model = new ScriptedChatModel((messages) => {
      clock.advance(50);
      const last = messages.at(-1);
      return last && last._getType() === "tool"
        ? usageMessage("audio failed, sorry")
        : toolCallMessage("fetch_audio", {}, "call-audio");
    });
    const agent = buildAgent({ model, tools: [fetchAudio], clock, records });

    const result = await agent.invoke(
      { messages: [{ role: "user", content: "transcribe" }] },
      { configurable: { thread_id: "thread-timeout" } },
    );

    expect(result.messages.at(-1)?.content).toBe("audio failed, sorry");
    expect(records).toHaveLength(1);
    const record = RunSegmentRecordSchema.parse(records[0]);
    expect(record.status).toBe("success");
    expect(record.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_call",
          toolName: "fetch_audio",
          status: "timeout",
          errorCode: "TIMEOUT",
        }),
        expect.objectContaining({
          type: "error",
          source: "tool",
          status: "timeout",
          code: "TIMEOUT",
        }),
      ]),
    );
    expect(record.tools.segment).toMatchObject({
      calls: 1,
      timeout: 1,
      error: 0,
    });
  });

  it("records a partial error record when the model provider fails", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const model = new ScriptedChatModel(() => {
      clock.advance(50);
      throw new Error("provider down");
    });
    const agent = buildAgent({ model, tools: [], clock, records });

    await expect(
      agent.invoke(
        { messages: [{ role: "user", content: "hi" }] },
        { configurable: { thread_id: "thread-model-error" } },
      ),
    ).rejects.toThrow("provider down");

    expect(records).toHaveLength(1);
    const record = RunSegmentRecordSchema.parse(records[0]);
    expect(record.status).toBe("error");
    expect(record.usage.segment.llmCalls).toBe(1);
    expect(record.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "llm_call",
          status: "error",
          errorMessage: "provider down",
        }),
        expect.objectContaining({
          type: "error",
          source: "model",
          message: "provider down",
        }),
      ]),
    );
  });

  it("records a partial cancelled record on model abort", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const controller = new AbortController();
    const model = new ScriptedChatModel(async (_messages, options) => {
      await new Promise<void>((resolve, reject) => {
        const signal = (options as { signal?: AbortSignal })?.signal;
        const timer = setTimeout(resolve, 200);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            const error = new Error("This operation was aborted");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
      });
      clock.advance(50);
      return usageMessage("late");
    });
    const agent = buildAgent({ model, tools: [], clock, records });

    setTimeout(() => controller.abort(), 20);
    await expect(
      agent.invoke(
        { messages: [{ role: "user", content: "slow" }] },
        {
          configurable: { thread_id: "thread-cancel" },
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow();

    expect(records).toHaveLength(1);
    const record = RunSegmentRecordSchema.parse(records[0]);
    expect(record.status).toBe("cancelled");
    expect(record.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "llm_call",
          status: "cancelled",
        }),
        expect.objectContaining({
          type: "cancellation",
          reason: "model_call_cancelled",
        }),
      ]),
    );
  });

  it("keeps metadata mode free of content and allows full content", async () => {
    const clock = createClock();
    const metadataRecords: RunSegmentRecord[] = [];
    const fetchText = tool(
      async () => {
        clock.advance(10);
        return JSON.stringify({
          ok: true,
          kind: "text",
          format: "txt",
          bytes: 5,
          text: "x".repeat(100),
          truncated: false,
          chars: 100,
        });
      },
      { name: "fetch_text", description: "read", schema: z.object({}) },
    );
    const model = new ScriptedChatModel((messages) => {
      clock.advance(50);
      const last = messages.at(-1);
      return last && last._getType() === "tool"
        ? usageMessage("y".repeat(100))
        : toolCallMessage("fetch_text", { a: "secret-arg" }, "call-1");
    });
    const metadataAgent = buildAgent({
      model,
      tools: [fetchText],
      clock,
      records: metadataRecords,
      contentMode: "metadata",
      previewLimit: 20,
    });
    await metadataAgent.invoke(
      {
        messages: [
          { role: "user", content: "secret-user-text " + "z".repeat(100) },
        ],
      },
      { configurable: { thread_id: "thread-metadata" } },
    );

    const metadataRecord = RunSegmentRecordSchema.parse(metadataRecords[0]);
    expect(metadataRecord.input).toEqual({
      role: "user",
      chars: "secret-user-text ".length + 100,
      attachments: [],
    });
    const metadataLlm = metadataRecord.events.filter(
      (event) => event.type === "llm_call",
    );
    for (const event of metadataLlm) {
      if (event.type === "llm_call") {
        expect(event.messages).toBeUndefined();
        expect(event.response).toBeUndefined();
        expect(event.systemPrompt).toBeUndefined();
      }
    }
    const metadataTool = metadataRecord.events.find(
      (event) => event.type === "tool_call",
    );
    if (metadataTool?.type === "tool_call") {
      expect(metadataTool.args).toBeUndefined();
      expect(metadataTool.result).toBeUndefined();
      expect(metadataTool.argKeys).toEqual(["a"]);
    }

    const clock2 = createClock();
    const fullRecords: RunSegmentRecord[] = [];
    const long = "f".repeat(500);
    const fullModel = new ScriptedChatModel((messages) => {
      clock2.advance(50);
      const last = messages.at(-1);
      return last && last._getType() === "tool"
        ? usageMessage(long)
        : toolCallMessage("fetch_text", { a: "arg" }, "call-2");
    });
    const fullAgent = buildAgent({
      model: fullModel,
      tools: [fetchText],
      clock: clock2,
      records: fullRecords,
      contentMode: "full",
      previewLimit: 10,
    });
    await fullAgent.invoke(
      { messages: [{ role: "user", content: long }] },
      { configurable: { thread_id: "thread-full" } },
    );
    const fullRecord = RunSegmentRecordSchema.parse(fullRecords[0]);
    expect(fullRecord.input?.text).toBe(long);
    const finalLlm = fullRecord.events.filter(
      (event) => event.type === "llm_call",
    )[1];
    if (finalLlm?.type === "llm_call") {
      expect(finalLlm.response).toBe(long);
    }
  });

  it("redacts secrets and base64 data URIs before preview truncation", async () => {
    const clock = createClock();
    const records: RunSegmentRecord[] = [];
    const apiKey = "sk-or-v1-abcdef1234567890";
    const dataUri = "data:image/png;base64,AAAA////";
    const model = new ScriptedChatModel(() => {
      clock.advance(50);
      return usageMessage(`Bearer leaked-token ${apiKey} ${dataUri} tail`);
    });
    const agent = buildAgent({
      model,
      tools: [],
      clock,
      records,
      previewLimit: 25,
    });

    await agent.invoke(
      {
        messages: [
          {
            role: "user",
            content: `my key ${apiKey} and ${dataUri} with more text`,
          },
        ],
      },
      { configurable: { thread_id: "thread-redact-preview" } },
    );

    expect(records).toHaveLength(1);
    const record = RunSegmentRecordSchema.parse(records[0]);
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain(apiKey);
    expect(serialized).not.toContain("leaked-token");
    expect(serialized).not.toContain("AAAA////");
    expect(record.redactions).toBeGreaterThan(0);
    expect(record.input?.text?.length).toBeLessThanOrEqual(25);
    const llm = record.events.find((event) => event.type === "llm_call");
    if (llm?.type === "llm_call") {
      expect(llm.response?.length).toBeLessThanOrEqual(25);
    }
  });

  it("never breaks the run when telemetry emit fails", async () => {
    const clock = createClock();
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const model = new ScriptedChatModel(() => {
      clock.advance(50);
      return usageMessage("ok");
    });
    const agent = buildAgent({
      model,
      tools: [],
      clock,
      records: [],
      emit: () => {
        throw new Error("sink down");
      },
    });

    const result = await agent.invoke(
      { messages: [{ role: "user", content: "hi" }] },
      { configurable: { thread_id: "thread-emit-fail" } },
    );
    expect(result.messages.at(-1)?.content).toBe("ok");
    expect(errorSpy).toHaveBeenCalled();
  });
});
