import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemorySaver } from "@langchain/langgraph-checkpoint";
import { createDeepAgent } from "deepagents";
import { ChatOpenRouter } from "@langchain/openrouter";
import { z } from "zod";

import { createModelProfileMiddleware } from "./middleware/model-profile.js";
import { ModelProfileState } from "./models/agent-schema.js";
import { loadProfileRuntime, createProfileRuntime } from "./composition.js";
import { createBuiltinRegistry } from "./models/builtin.js";
import { resolveProfile, resolveRoleRecord } from "./models/resolve.js";
import { ModelProfileError, ModelRoleError } from "./models/resolve.js";

const TEST_OPENROUTER_API_KEY = "test-key";

// Placeholder model instance - will be replaced by wrapModelCall middleware
const placeholderModel = new ChatOpenRouter({
  model: "deepseek/deepseek-v4.1-flash-1017",
  apiKey: TEST_OPENROUTER_API_KEY,
  temperature: 0,
});

// Context schema for tests (matches middleware)
const ModelProfileContextSchema = z.object({
  requestedProfile: z.string().trim().min(1).optional(),
});

// Mock fetch to avoid real API calls
const fetchMock = vi.fn();

function createMockOpenRouterResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// Type helper for agent state
interface TestAgentState {
  profileId?: string;
  resolvedModels?: {
    agent?: { id: string; provider: string; model: string };
    structured?: { id: string; provider: string; model: string };
    vision?: { id: string; provider: string; model: string };
    transcription?: { id: string; provider: string; model: string };
  };
}

// Type for the test agent
type TestAgent = ReturnType<typeof createDeepAgent>;

describe("model profile runtime selection (B1-B3)", () => {
  beforeAll(() => {
    vi.stubEnv("OPENROUTER_API_KEY", TEST_OPENROUTER_API_KEY);
    vi.stubGlobal("fetch", fetchMock);
  });

  beforeEach(() => {
    fetchMock.mockReset();
    // Default mock for chat completions - create fresh response each time
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        createMockOpenRouterResponse({
          id: "test-completion",
          choices: [{ message: { role: "assistant", content: "Test response" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
      ),
    );
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function createTestAgent(env: Record<string, string> = {}): TestAgent {
    // Create middleware inside the test so it picks up the stubbed env
    const middleware = createModelProfileMiddleware(env as any);
    return createDeepAgent({
      model: placeholderModel,
      tools: [],
      systemPrompt: "Test agent",
      stateSchema: ModelProfileState,
      contextSchema: ModelProfileContextSchema,
      middleware: [middleware],
      checkpointer: new MemorySaver(),
    });
  }

  async function getAgentState(
    agent: TestAgent,
    threadId: string,
  ): Promise<TestAgentState> {
    const state = await agent.getState({ configurable: { thread_id: threadId } });
    return state.values as TestAgentState;
  }

  it("initializes default profile from env on first run", async () => {
    const agent = createTestAgent({
      AGENT_MODEL: "test/agent-model",
      STRUCTURED_MODEL: "test/structured-model",
    });

    const result = await agent.invoke(
      { messages: [{ role: "user", content: "Hello" }] },
      { configurable: { thread_id: "test-thread-1" } },
    );

    expect(result.messages.length).toBeGreaterThan(0);
    // Check that profileId was set in state
    const state = await getAgentState(agent, "test-thread-1");
    expect(state.profileId).toBe("default");
    expect(state.resolvedModels).toBeDefined();
    expect(state.resolvedModels?.agent?.model).toBe("test/agent-model");
    expect(state.resolvedModels?.structured?.model).toBe("test/structured-model");
  });

  it("uses AGENT_MODEL_PROFILE env var for profile selection", async () => {
    const agent = createTestAgent({
      AGENT_MODEL_PROFILE: "example",
    });

    const result = await agent.invoke(
      { messages: [{ role: "user", content: "Hello" }] },
      { configurable: { thread_id: "test-thread-2" } },
    );

    expect(result.messages.length).toBeGreaterThan(0);
    const state = await getAgentState(agent, "test-thread-2");
    expect(state.profileId).toBe("example");
    // example profile uses fixed model IDs
    expect(state.resolvedModels?.agent?.model).toBe("deepseek/deepseek-v4.1-flash-1017");
  });

  it("explicit requestedProfile in context takes precedence over env", async () => {
    const agent = createTestAgent({
      AGENT_MODEL_PROFILE: "example",
    });

    const result = await agent.invoke(
      { messages: [{ role: "user", content: "Hello" }] },
      { configurable: { thread_id: "test-thread-3" }, context: { requestedProfile: "default" } },
    );

    expect(result.messages.length).toBeGreaterThan(0);
    const state = await getAgentState(agent, "test-thread-3");
    expect(state.profileId).toBe("default");
  });

  it("accepts requestedProfile via config.configurable fallback", async () => {
    const agent = createTestAgent({});

    await agent.invoke(
      { messages: [{ role: "user", content: "Hello" }] },
      {
        configurable: {
          thread_id: "test-thread-configurable",
          requestedProfile: "example",
        },
      },
    );

    const state = await getAgentState(agent, "test-thread-configurable");
    expect(state.profileId).toBe("example");
  });

  it("rejects profile change via configurable mid-thread", async () => {
    const agent = createTestAgent({});

    await agent.invoke(
      { messages: [{ role: "user", content: "Hello" }] },
      { configurable: { thread_id: "test-thread-4-configurable" } },
    );

    await expect(
      agent.invoke(
        { messages: [{ role: "user", content: "Hello again" }] },
        {
          configurable: {
            thread_id: "test-thread-4-configurable",
            requestedProfile: "example",
          },
        },
      ),
    ).rejects.toThrow(/Cannot change model profile mid-thread/);
  });

  it("rejects an unknown persisted profile instead of falling back", async () => {
    const agent = createTestAgent({});

    await agent.invoke(
      { messages: [{ role: "user", content: "Hello" }] },
      { configurable: { thread_id: "test-thread-missing-profile" } },
    );

    await agent.updateState(
      { configurable: { thread_id: "test-thread-missing-profile" } },
      { profileId: "missing" },
    );

    await expect(
      agent.invoke(
        { messages: [{ role: "user", content: "Again" }] },
        { configurable: { thread_id: "test-thread-missing-profile" } },
      ),
    ).rejects.toThrow(/Unknown model profile "missing"/);
  });

  it("rejects profile change mid-thread", async () => {
    const agent = createTestAgent({
      AGENT_MODEL_PROFILE: "default",
    });

    // First run with default profile
    await agent.invoke(
      { messages: [{ role: "user", content: "Hello" }] },
      { configurable: { thread_id: "test-thread-4" } },
    );

    // Second run in same thread with different profile should throw
    await expect(
      agent.invoke(
        { messages: [{ role: "user", content: "Hello again" }] },
        { configurable: { thread_id: "test-thread-4" }, context: { requestedProfile: "example" } },
      ),
    ).rejects.toThrow(/Cannot change model profile mid-thread/);
  });

  it("resumes with same profile after HITL-style interrupt", async () => {
    const agent = createTestAgent({
      AGENT_MODEL_PROFILE: "example",
    });

    // First run
    await agent.invoke(
      { messages: [{ role: "user", content: "Hello" }] },
      { configurable: { thread_id: "test-thread-5" } },
    );

    // Simulate resume (no context/profile override)
    const result = await agent.invoke(
      { messages: [{ role: "user", content: "Continue" }] },
      { configurable: { thread_id: "test-thread-5" } },
    );

    expect(result.messages.length).toBeGreaterThan(0);
    const state = await getAgentState(agent, "test-thread-5");
    expect(state.profileId).toBe("example");
  });

  it("different threads can have different profiles", async () => {
    const agent = createTestAgent({});

    // Thread 1 with default profile
    await agent.invoke(
      { messages: [{ role: "user", content: "Thread 1" }] },
      { configurable: { thread_id: "thread-a" } },
    );

    // Thread 2 with example profile via context
    await agent.invoke(
      { messages: [{ role: "user", content: "Thread 2" }] },
      { configurable: { thread_id: "thread-b" }, context: { requestedProfile: "example" } },
    );

    const stateA = await getAgentState(agent, "thread-a");
    const stateB = await getAgentState(agent, "thread-b");

    expect(stateA.profileId).toBe("default");
    expect(stateB.profileId).toBe("example");
  });

  it("rejects unknown profile", async () => {
    const agent = createTestAgent({});

    await expect(
      agent.invoke(
        { messages: [{ role: "user", content: "Hello" }] },
        { configurable: { thread_id: "test-thread-6" }, context: { requestedProfile: "nonexistent" } },
      ),
    ).rejects.toThrow(ModelProfileError);
  });

  it("stores resolved models per role for debugging", async () => {
    const agent = createTestAgent({
      AGENT_MODEL: "custom/agent-model",
      STRUCTURED_MODEL: "custom/structured-model",
    });

    await agent.invoke(
      { messages: [{ role: "user", content: "Hello" }] },
      { configurable: { thread_id: "test-thread-7" } },
    );

    const state = await getAgentState(agent, "test-thread-7");
    expect(state.resolvedModels).toMatchObject({
      agent: { model: "custom/agent-model", provider: "openrouter" },
      structured: { model: "custom/structured-model", provider: "openrouter" },
    });
    // vision/transcription not in default profile without env
    expect(state.resolvedModels?.vision).toBeUndefined();
    expect(state.resolvedModels?.transcription).toBeUndefined();
  });
});

describe("composition root integration", () => {
  beforeAll(() => {
    vi.stubEnv("OPENROUTER_API_KEY", TEST_OPENROUTER_API_KEY);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("loadProfileRuntime returns correct profile with env overrides", () => {
    const runtime = loadProfileRuntime({
      OPENROUTER_API_KEY: TEST_OPENROUTER_API_KEY,
      AGENT_MODEL: "test/agent",
      AGENT_MODEL_PROFILE: "example",
    });

    expect(runtime.profile.id).toBe("example");
    // Named profile ignores model env overrides
    expect(runtime.createChatModel("agent")).toBeDefined();
  });

  it("loadProfileRuntime uses default profile when no AGENT_MODEL_PROFILE", () => {
    const runtime = loadProfileRuntime({
      OPENROUTER_API_KEY: TEST_OPENROUTER_API_KEY,
      AGENT_MODEL: "test/agent-override",
    });

    expect(runtime.profile.id).toBe("default");
    // Default profile uses model env overrides
    expect(runtime.createChatModel("agent")).toBeDefined();
  });

  it("createProfileRuntime with explicit profile", () => {
    const registry = createBuiltinRegistry({});
    const profile = resolveProfile(registry, { env: {}, requestedProfile: "example" });
    const runtime = createProfileRuntime(
      registry,
      profile,
      { openrouter: { apiKey: TEST_OPENROUTER_API_KEY } },
    );

    expect(runtime.profile.id).toBe("example");
    expect(runtime.createChatModel("agent")).toBeDefined();
    expect(runtime.createVisionModelFactory()).toBeDefined();
    expect(runtime.createTranscriber()).toBeDefined();
  });
});

describe("lazy role errors preserved (B2.1, B4.2)", () => {
  beforeAll(() => {
    vi.stubEnv("OPENROUTER_API_KEY", TEST_OPENROUTER_API_KEY);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("default profile without VISION_MODEL throws on vision model access", () => {
    const runtime = loadProfileRuntime({});

    const factory = runtime.createVisionModelFactory();
    expect(factory).toBeTypeOf("function");
    expect(() => factory()).toThrow("VISION_MODEL is not configured.");
  });

  it("default profile without AUDIO_TRANSCRIPTION_MODEL throws on transcriber access", async () => {
    const runtime = loadProfileRuntime({});

    const transcriber = runtime.createTranscriber();
    expect(transcriber).toBeTypeOf("function");
    await expect(
      transcriber({ audio: Buffer.from([1]), format: "webm" }),
    ).rejects.toMatchObject({
      code: "CONFIG_ERROR",
      message: "AUDIO_TRANSCRIPTION_MODEL is not configured.",
    });
  });

  it("named profile without vision role throws ModelRoleError", () => {
    const registry = createBuiltinRegistry({});
    const profile = {
      id: "agent-only",
      roles: { agent: "deepseek-flash" },
    };
    const customRegistry = {
      ...registry,
      profiles: [...registry.profiles, profile],
    };
    const runtime = createProfileRuntime(
      customRegistry,
      profile,
      { openrouter: { apiKey: TEST_OPENROUTER_API_KEY } },
    );

    const factory = runtime.createVisionModelFactory();
    expect(() => factory()).toThrow(ModelRoleError);
    expect(() => factory()).toThrow('has no "vision" model configured');
  });
});
