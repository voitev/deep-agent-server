import { describe, expect, it } from "vitest";
import type { ChatOpenRouter } from "@langchain/openrouter";

import {
  createProfileRuntime,
  createProfileRuntimeResolver,
  loadProfileRuntime,
  readProfileIdFromRuntime,
  readProviderCredentials,
} from "./composition.js";
import {
  createBuiltinRegistry,
  DEFAULT_AGENT_MODEL_ID,
  DEFAULT_STRUCTURED_MODEL_ID,
} from "./models/builtin.js";
import {
  ModelProfileError,
  ModelRoleError,
  resolveProfile,
} from "./models/resolve.js";

describe("profile composition", () => {
  it("builds chat and structured models through the registry and env credentials", () => {
    const env = {
      OPENROUTER_API_KEY: "  test-key  ",
      AGENT_MODEL: "test/agent",
      STRUCTURED_MODEL: "test/structured",
    };
    const runtime = loadProfileRuntime(env);

    expect(runtime.profile.id).toBe("default");
    expect(runtime.credentials).toEqual({
      openrouter: { apiKey: "test-key" },
    });
    expect(JSON.stringify(runtime.registry)).not.toContain("test-key");

    const agent = runtime.createChatModel("agent") as ChatOpenRouter;
    expect(agent.model).toBe("test/agent");
    expect(agent.temperature).toBe(0);
    expect(agent.modelKwargs).toEqual({ provider: { sort: "price" } });

    const structured = runtime.createChatModel(
      "structured",
    ) as ChatOpenRouter;
    expect(structured.model).toBe("test/structured");
    expect(structured.temperature).toBe(0);
    expect(structured.modelKwargs).toBeUndefined();
  });

  it("uses named profile model ids regardless of model env overrides", () => {
    const env = {
      OPENROUTER_API_KEY: "test-key",
      AGENT_MODEL: "test/agent-override",
      AGENT_MODEL_PROFILE: "example",
    };

    const selected = loadProfileRuntime(env);
    expect(selected.profile.id).toBe("example");
    expect((selected.createChatModel("agent") as ChatOpenRouter).model).toBe(
      DEFAULT_AGENT_MODEL_ID,
    );
    expect(
      (selected.createChatModel("structured") as ChatOpenRouter).model,
    ).toBe(DEFAULT_STRUCTURED_MODEL_ID);

    const explicit = loadProfileRuntime(env, "default");
    expect(explicit.profile.id).toBe("default");
    expect((explicit.createChatModel("agent") as ChatOpenRouter).model).toBe(
      "test/agent-override",
    );
  });

  it("rejects unknown and disabled profile selections", () => {
    expect(() => loadProfileRuntime({}, "missing")).toThrow(
      ModelProfileError,
    );
    expect(() => loadProfileRuntime({}, "missing")).toThrow(
      'Unknown model profile "missing". Available profiles: default, example.',
    );

    const registry = createBuiltinRegistry({});
    const defaultProfile = registry.profiles.find(
      (profile) => profile.id === "default",
    );
    expect(defaultProfile).toBeDefined();
    defaultProfile!.enabled = false;

    expect(() => resolveProfile(registry, { env: {} })).toThrow(
      ModelProfileError,
    );
    expect(() => resolveProfile(registry, { env: {} })).toThrow(
      'Model profile "default" is disabled.',
    );
  });

  it("rejects disabled models and capability mismatches when resolving roles", () => {
    const base = createBuiltinRegistry({});
    const profile = base.profiles.find((item) => item.id === "example")!;
    const credentials = readProviderCredentials({
      OPENROUTER_API_KEY: "test-key",
    });

    const disabledRegistry = {
      ...base,
      models: base.models.map((model) =>
        model.id === "deepseek-flash" ? { ...model, enabled: false } : model,
      ),
    };
    const disabledRuntime = createProfileRuntime(
      disabledRegistry,
      profile,
      credentials,
    );
    expect(() => disabledRuntime.createChatModel("agent")).toThrow(
      ModelRoleError,
    );
    expect(() => disabledRuntime.createChatModel("agent")).toThrow(
      'Model profile "example" role "agent" references disabled model "deepseek-flash".',
    );

    const noVisionRegistry = {
      ...base,
      models: base.models.map((model) =>
        model.id === "deepseek-flash"
          ? { ...model, capabilities: ["chat" as const] }
          : model,
      ),
    };
    const noVisionRuntime = createProfileRuntime(
      noVisionRegistry,
      profile,
      credentials,
    );
    expect(() => noVisionRuntime.createVisionModelFactory()()).toThrow(
      ModelRoleError,
    );
    expect(() => noVisionRuntime.createVisionModelFactory()()).toThrow(
      'Model profile "example" role "vision" references model "deepseek-flash" without "vision" capability.',
    );
  });

  it("fails lazily for default profile vision and transcription roles without env", async () => {
    const runtime = loadProfileRuntime({});

    const factory = runtime.createVisionModelFactory();
    expect(factory).toBeTypeOf("function");
    expect(() => factory()).toThrow("VISION_MODEL is not configured.");

    const transcriber = runtime.createTranscriber();
    expect(transcriber).toBeTypeOf("function");
    await expect(
      transcriber({ audio: Buffer.from([1]), format: "webm" }),
    ).rejects.toMatchObject({
      name: "TranscriptionError",
      code: "CONFIG_ERROR",
      message: "AUDIO_TRANSCRIPTION_MODEL is not configured.",
    });
  });

  it("fails lazily for optional roles missing from a named profile", async () => {
    const base = createBuiltinRegistry({});
    const profile = {
      id: "agent-only",
      roles: { agent: "deepseek-flash" },
    };
    const registry = {
      ...base,
      profiles: [...base.profiles, profile],
    };
    const runtime = createProfileRuntime(
      registry,
      profile,
      readProviderCredentials({ OPENROUTER_API_KEY: "test-key" }),
    );

    expect(() => runtime.createVisionModelFactory()()).toThrow(ModelRoleError);
    expect(() => runtime.createVisionModelFactory()()).toThrow(
      'Model profile "agent-only" has no "vision" model configured.',
    );

    const transcriber = runtime.createTranscriber();
    await expect(
      transcriber({ audio: Buffer.from([1]), format: "webm" }),
    ).rejects.toMatchObject({
      code: "CONFIG_ERROR",
      message:
        'Model profile "agent-only" has no "transcription" model configured.',
    });
  });

  it("does not expose secrets in model builder errors", () => {
    const runtime = loadProfileRuntime({});
    expect(() => runtime.createChatModel("agent")).toThrow(
      "OPENROUTER_API_KEY is not configured.",
    );
  });

  it("resolves profiles lazily, caches runtimes and never falls back on unknown ids", () => {
    const env = {
      OPENROUTER_API_KEY: "test-key",
      AGENT_MODEL: "env/agent",
      AGENT_MODEL_PROFILE: "example",
    };
    const resolve = createProfileRuntimeResolver(env);

    expect(resolve().profile.id).toBe("example");
    expect(resolve("default").profile.id).toBe("default");
    expect((resolve("default").createChatModel("agent") as ChatOpenRouter).model).toBe(
      "env/agent",
    );
    expect(resolve("default")).toBe(resolve("default"));
    expect(resolve("example")).toBe(resolve());

    expect(() => resolve("missing")).toThrow(ModelProfileError);
    expect(() => resolve("missing")).toThrow(
      'Unknown model profile "missing". Available profiles: default, example.',
    );
  });

  it("reads the persisted profile id from tool runtime state", () => {
    expect(readProfileIdFromRuntime({ state: { profileId: "example" } })).toBe(
      "example",
    );
    expect(readProfileIdFromRuntime({ state: { profileId: " default " } })).toBe(
      "default",
    );
    expect(readProfileIdFromRuntime({ state: {} })).toBeUndefined();
    expect(readProfileIdFromRuntime({ state: { profileId: "" } })).toBeUndefined();
    expect(readProfileIdFromRuntime(undefined)).toBeUndefined();
  });
});
