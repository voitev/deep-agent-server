import { describe, expect, it } from "vitest";
import {
  buildDefaultProfile,
  createBuiltinRegistry,
  DEFAULT_AGENT_MODEL_ID,
  DEFAULT_STRUCTURED_MODEL_ID,
  EXAMPLE_TRANSCRIPTION_MODEL_ID,
  EXAMPLE_VISION_MODEL_ID,
} from "./builtin.js";

describe("built-in model registry", () => {
  it("builds the default profile from code fallbacks when env is empty", () => {
    const { models, profile } = buildDefaultProfile({});

    expect(profile).toEqual({
      id: "default",
      roles: {
        agent: "default-agent",
        structured: "default-structured",
      },
    });
    expect(models.map((model) => model.id)).toEqual([
      "default-agent",
      "default-structured",
    ]);
    expect(models[0]).toEqual({
      id: "default-agent",
      provider: "openrouter",
      model: DEFAULT_AGENT_MODEL_ID,
      capabilities: ["chat"],
      enabled: true,
      params: {
        temperature: 0,
        provider: { sort: "price" },
      },
    });
    expect(models[1]).toEqual({
      id: "default-structured",
      provider: "openrouter",
      model: DEFAULT_STRUCTURED_MODEL_ID,
      capabilities: ["structured"],
      enabled: true,
      params: { temperature: 0 },
    });
  });

  it("prefers env values and trims them", () => {
    const { models, profile } = buildDefaultProfile({
      AGENT_MODEL: "  test/agent-model  ",
      STRUCTURED_MODEL: " test/structured-model ",
      VISION_MODEL: " test/vision-model ",
      AUDIO_TRANSCRIPTION_MODEL: " test/transcription-model ",
    });

    expect(profile.roles).toEqual({
      agent: "default-agent",
      structured: "default-structured",
      vision: "default-vision",
      transcription: "default-transcription",
    });
    expect(models.find((model) => model.id === "default-agent")?.model).toBe(
      "test/agent-model",
    );
    expect(
      models.find((model) => model.id === "default-structured")?.model,
    ).toBe("test/structured-model");
    expect(models.find((model) => model.id === "default-vision")).toEqual({
      id: "default-vision",
      provider: "openrouter",
      model: "test/vision-model",
      capabilities: ["vision"],
      enabled: true,
      params: { temperature: 0 },
    });
    expect(
      models.find((model) => model.id === "default-transcription"),
    ).toEqual({
      id: "default-transcription",
      provider: "openrouter",
      model: "test/transcription-model",
      capabilities: ["transcription"],
      enabled: true,
    });
  });

  it("treats blank env values as unset", () => {
    const { models, profile } = buildDefaultProfile({
      AGENT_MODEL: "   ",
      STRUCTURED_MODEL: "\t",
      VISION_MODEL: " ",
      AUDIO_TRANSCRIPTION_MODEL: "",
    });

    expect(profile.roles).toEqual({
      agent: "default-agent",
      structured: "default-structured",
    });
    expect(models).toHaveLength(2);
    expect(models[0]?.model).toBe(DEFAULT_AGENT_MODEL_ID);
    expect(models[1]?.model).toBe(DEFAULT_STRUCTURED_MODEL_ID);
  });

  it("includes a validated named example profile covering every role", () => {
    const registry = createBuiltinRegistry({});

    const example = registry.profiles.find(
      (profile) => profile.id === "example",
    );
    expect(example?.roles).toEqual({
      agent: "deepseek-flash",
      structured: "gpt-oss-20b",
      vision: "deepseek-flash",
      transcription: "qwen3-asr",
    });

    const records = new Map(
      registry.models.map((model) => [model.id, model] as const),
    );
    expect(records.get("deepseek-flash")).toMatchObject({
      model: DEFAULT_AGENT_MODEL_ID,
      capabilities: ["chat", "vision"],
    });
    expect(records.get("gpt-oss-20b")).toMatchObject({
      model: DEFAULT_STRUCTURED_MODEL_ID,
      capabilities: ["chat", "structured"],
    });
    expect(records.get("qwen3-asr")).toMatchObject({
      model: EXAMPLE_TRANSCRIPTION_MODEL_ID,
      capabilities: ["transcription"],
    });
    expect(records.get("deepseek-flash")?.model).toBe(
      EXAMPLE_VISION_MODEL_ID,
    );
  });

  it("validates the built-in registry with env overrides", () => {
    const registry = createBuiltinRegistry({
      AGENT_MODEL: "test/agent",
      VISION_MODEL: "test/vision",
    });

    expect(registry.profiles.map((profile) => profile.id)).toEqual([
      "default",
      "example",
    ]);
    expect(
      registry.profiles.find((profile) => profile.id === "default")?.roles,
    ).toEqual({
      agent: "default-agent",
      structured: "default-structured",
      vision: "default-vision",
    });
  });
});
