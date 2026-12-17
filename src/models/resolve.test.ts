import { describe, expect, it } from "vitest";
import {
  createBuiltinRegistry,
  DEFAULT_AGENT_MODEL_ID,
  DEFAULT_STRUCTURED_MODEL_ID,
  EXAMPLE_TRANSCRIPTION_MODEL_ID,
} from "./builtin.js";
import {
  ModelProfileError,
  ModelRoleError,
  resolveProfile,
  resolveProfileId,
  resolveRoleRecord,
} from "./resolve.js";

describe("model profile resolution", () => {
  it("uses the env-derived default profile and code fallbacks with empty env", () => {
    const env = {};
    const registry = createBuiltinRegistry(env);
    const profile = resolveProfile(registry, { env });

    expect(profile.id).toBe("default");
    expect(resolveRoleRecord(registry, profile, "agent")).toMatchObject({
      model: DEFAULT_AGENT_MODEL_ID,
      capabilities: ["chat"],
      params: { temperature: 0, provider: { sort: "price" } },
    });
    expect(resolveRoleRecord(registry, profile, "structured")).toMatchObject({
      model: DEFAULT_STRUCTURED_MODEL_ID,
      capabilities: ["structured"],
      params: { temperature: 0 },
    });
  });

  it("fails lazily for vision and transcription roles missing from the default profile", () => {
    const env = {};
    const registry = createBuiltinRegistry(env);
    const profile = resolveProfile(registry, { env });

    expect(profile.roles.vision).toBeUndefined();
    expect(profile.roles.transcription).toBeUndefined();
    expect(() => resolveRoleRecord(registry, profile, "vision")).toThrow(
      ModelRoleError,
    );
    expect(() => resolveRoleRecord(registry, profile, "vision")).toThrow(
      'Model profile "default" has no "vision" model configured.',
    );
    expect(() => resolveRoleRecord(registry, profile, "transcription")).toThrow(
      'Model profile "default" has no "transcription" model configured.',
    );
  });

  it("supports a partial env with only one optional role configured", () => {
    const visionEnv = { VISION_MODEL: "test/vision" };
    const visionRegistry = createBuiltinRegistry(visionEnv);
    const visionProfile = resolveProfile(visionRegistry, { env: visionEnv });

    expect(visionProfile.roles.vision).toBe("default-vision");
    expect(resolveRoleRecord(visionRegistry, visionProfile, "vision")).toMatchObject(
      { model: "test/vision", capabilities: ["vision"] },
    );
    expect(visionProfile.roles.transcription).toBeUndefined();
    expect(() =>
      resolveRoleRecord(visionRegistry, visionProfile, "transcription"),
    ).toThrow(ModelRoleError);

    const audioEnv = { AUDIO_TRANSCRIPTION_MODEL: "test/transcription" };
    const audioRegistry = createBuiltinRegistry(audioEnv);
    const audioProfile = resolveProfile(audioRegistry, { env: audioEnv });

    expect(audioProfile.roles.vision).toBeUndefined();
    expect(audioProfile.roles.transcription).toBe("default-transcription");
    expect(
      resolveRoleRecord(audioRegistry, audioProfile, "transcription"),
    ).toMatchObject({
      model: "test/transcription",
      capabilities: ["transcription"],
    });
  });

  it("treats blank and whitespace env values as unset", () => {
    const env = {
      AGENT_MODEL: "  ",
      STRUCTURED_MODEL: "\t",
      VISION_MODEL: " ",
      AUDIO_TRANSCRIPTION_MODEL: "",
      AGENT_MODEL_PROFILE: "   ",
    };
    const registry = createBuiltinRegistry(env);
    const profile = resolveProfile(registry, { env });

    expect(profile.id).toBe("default");
    expect(resolveRoleRecord(registry, profile, "agent").model).toBe(
      DEFAULT_AGENT_MODEL_ID,
    );
    expect(resolveRoleRecord(registry, profile, "structured").model).toBe(
      DEFAULT_STRUCTURED_MODEL_ID,
    );
    expect(profile.roles.vision).toBeUndefined();
    expect(profile.roles.transcription).toBeUndefined();
  });

  it("uses env model overrides only for the default profile", () => {
    const env = {
      AGENT_MODEL: "test/agent",
      STRUCTURED_MODEL: "test/structured",
      VISION_MODEL: "test/vision",
      AUDIO_TRANSCRIPTION_MODEL: "test/transcription",
      AGENT_MODEL_PROFILE: "example",
    };
    const registry = createBuiltinRegistry(env);

    const selected = resolveProfile(registry, { env });
    expect(selected.id).toBe("example");
    expect(resolveRoleRecord(registry, selected, "agent")).toMatchObject({
      id: "deepseek-flash",
      model: DEFAULT_AGENT_MODEL_ID,
    });
    expect(resolveRoleRecord(registry, selected, "transcription")).toMatchObject({
      id: "qwen3-asr",
      model: EXAMPLE_TRANSCRIPTION_MODEL_ID,
    });

    const defaultProfile = resolveProfile(registry, {
      env,
      requestedProfile: "default",
    });
    expect(resolveRoleRecord(registry, defaultProfile, "agent").model).toBe(
      "test/agent",
    );
    expect(resolveRoleRecord(registry, defaultProfile, "vision").model).toBe(
      "test/vision",
    );
  });

  it("prefers explicit profile over AGENT_MODEL_PROFILE over default", () => {
    const env = { AGENT_MODEL_PROFILE: "example" };
    const registry = createBuiltinRegistry(env);

    expect(resolveProfileId(registry, { env })).toBe("example");
    expect(
      resolveProfileId(registry, { env, requestedProfile: "default" }),
    ).toBe("default");
    expect(
      resolveProfileId(registry, { env: {}, requestedProfile: " example " }),
    ).toBe("example");
    expect(resolveProfileId(registry, { env: {} })).toBe("default");
    expect(
      resolveProfileId(registry, {
        env,
        requestedProfile: "   ",
      }),
    ).toBe("example");
  });

  it("rejects unknown explicit and env-selected profiles", () => {
    const registry = createBuiltinRegistry({});

    expect(() =>
      resolveProfile(registry, { env: {}, requestedProfile: "missing" }),
    ).toThrow(
      new ModelProfileError(
        'Unknown model profile "missing". Available profiles: default, example.',
      ),
    );

    expect(() =>
      resolveProfile(registry, { env: { AGENT_MODEL_PROFILE: "missing" } }),
    ).toThrow(ModelProfileError);
  });
});
