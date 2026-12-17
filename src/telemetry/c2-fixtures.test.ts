import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ChatOpenRouter } from "@langchain/openrouter";
import { createMiddleware } from "langchain";
import { createDeepAgent } from "deepagents";
import { StateSchema } from "@langchain/langgraph";
import { MemorySaver } from "@langchain/langgraph-checkpoint";

import { createTelemetryMiddleware } from "../middleware/telemetry.js";
import { TelemetryRegistry } from "./collector.js";
import { RunSegmentRecordSchema, type RunSegmentRecord } from "./schema.js";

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
    })
    .optional(),
});

const fetchMock = vi.fn();

function openRouterResponse() {
  return new Response(
    JSON.stringify({
      id: "gen-fixture-1",
      object: "chat.completion",
      created: 1766000000,
      model: agentModel.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "provider answer" },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 11,
        completion_tokens: 4,
        total_tokens: 15,
        prompt_tokens_details: { cached_tokens: 3 },
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

describe("C2.5 runtime event fixtures (installed LangChain/LangGraph)", () => {
  beforeAll(() => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.stubGlobal("fetch", fetchMock);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("maps ChatOpenRouter usage/finish_reason through wrapModelCall", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(openRouterResponse());

    const records: RunSegmentRecord[] = [];
    const clock = { now: Date.parse("2026-12-17T11:00:00.000Z") };
    const model = new ChatOpenRouter({
      model: agentModel.model,
      apiKey: "test-key",
      temperature: 0,
    });

    const agent = createDeepAgent({
      model,
      tools: [],
      systemPrompt: "Fixtures",
      middleware: [
        createMiddleware({
          name: "fixtureProfile",
          stateSchema: TestProfileState,
          beforeAgent: async () => ({
            profileId: "default",
            resolvedModels: { agent: agentModel },
          }),
        }),
        createTelemetryMiddleware({
          contentMode: "preview",
          previewLimit: 200,
          registry: new TelemetryRegistry(),
          now: () => {
            clock.now += 25;
            return clock.now;
          },
          emit: (record) => {
            records.push(record);
          },
        }),
      ],
      checkpointer: new MemorySaver(),
    });

    const result = await agent.invoke(
      { messages: [{ role: "user", content: "hi" }] },
      { configurable: { thread_id: "thread-fixture" } },
    );

    expect(result.messages.at(-1)?.content).toBe("provider answer");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(records).toHaveLength(1);
    const record = RunSegmentRecordSchema.parse(records[0]);
    const llm = record.events.find((event) => event.type === "llm_call");
    expect(llm).toMatchObject({
      type: "llm_call",
      provider: agentModel.provider,
      model: agentModel.model,
      finishReason: "stop",
      streaming: false,
      status: "success",
      response: "provider answer",
      usage: {
        inputTokens: 11,
        outputTokens: 4,
        totalTokens: 15,
        cacheReadTokens: 3,
        reasoningTokens: 2,
      },
    });
  });
});
