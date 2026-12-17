import {
  validateModelRegistry,
  type ModelEnvironment,
  type ModelProfile,
  type ModelRecord,
  type ModelRegistry,
  type ProfileRoles,
} from "./registry.js";

export type { ModelEnvironment } from "./registry.js";

export const DEFAULT_AGENT_MODEL_ID = "deepseek/deepseek-v4.1-flash-1017";
export const DEFAULT_STRUCTURED_MODEL_ID = "openai/gpt-oss-20b";
export const EXAMPLE_VISION_MODEL_ID = "deepseek/deepseek-v4.1-flash-1017";
export const EXAMPLE_TRANSCRIPTION_MODEL_ID = "qwen/qwen3-asr-1.7b";

function readEnv(env: ModelEnvironment, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/**
 * Builds the `default` profile from env. AGENT_MODEL and STRUCTURED_MODEL fall
 * back to code defaults, matching the historical model configuration. Vision
 * and transcription have no code default: when their env var is empty the role
 * is omitted from the profile and fails lazily when the tool is invoked.
 */
export function buildDefaultProfile(env: ModelEnvironment): {
  models: ModelRecord[];
  profile: ModelProfile;
} {
  const agentModel = readEnv(env, "AGENT_MODEL") ?? DEFAULT_AGENT_MODEL_ID;
  const structuredModel =
    readEnv(env, "STRUCTURED_MODEL") ?? DEFAULT_STRUCTURED_MODEL_ID;
  const visionModel = readEnv(env, "VISION_MODEL");
  const transcriptionModel = readEnv(env, "AUDIO_TRANSCRIPTION_MODEL");

  const models: ModelRecord[] = [
    {
      id: "default-agent",
      provider: "openrouter",
      model: agentModel,
      capabilities: ["chat"],
      enabled: true,
      params: {
        temperature: 0,
        provider: { sort: "price" },
      },
    },
    {
      id: "default-structured",
      provider: "openrouter",
      model: structuredModel,
      capabilities: ["structured"],
      enabled: true,
      params: { temperature: 0 },
    },
  ];

  if (visionModel) {
    models.push({
      id: "default-vision",
      provider: "openrouter",
      model: visionModel,
      capabilities: ["vision"],
      enabled: true,
      params: { temperature: 0 },
    });
  }

  if (transcriptionModel) {
    models.push({
      id: "default-transcription",
      provider: "openrouter",
      model: transcriptionModel,
      capabilities: ["transcription"],
      enabled: true,
    });
  }

  const roles: ProfileRoles = {
    agent: "default-agent",
    structured: "default-structured",
    ...(visionModel ? { vision: "default-vision" } : {}),
    ...(transcriptionModel
      ? { transcription: "default-transcription" }
      : {}),
  };

  return {
    models,
    profile: { id: "default", roles },
  };
}

const EXAMPLE_MODELS: ModelRecord[] = [
  {
    id: "deepseek-flash",
    provider: "openrouter",
    model: DEFAULT_AGENT_MODEL_ID,
    capabilities: ["chat", "vision"],
    enabled: true,
    params: {
      temperature: 0,
      provider: { sort: "price" },
    },
  },
  {
    id: "gpt-oss-20b",
    provider: "openrouter",
    model: DEFAULT_STRUCTURED_MODEL_ID,
    capabilities: ["chat", "structured"],
    enabled: true,
    params: { temperature: 0 },
  },
  {
    id: "qwen3-asr",
    provider: "openrouter",
    model: EXAMPLE_TRANSCRIPTION_MODEL_ID,
    capabilities: ["transcription"],
    enabled: true,
  },
];

const EXAMPLE_PROFILE: ModelProfile = {
  id: "example",
  roles: {
    agent: "deepseek-flash",
    structured: "gpt-oss-20b",
    vision: "deepseek-flash",
    transcription: "qwen3-asr",
  },
};

/**
 * Built-in registry: the env-derived `default` profile plus a static named
 * `example` profile covering every role. Used by the runtime resolver and
 * composition root for per-thread profile selection.
 */
export function createBuiltinRegistry(
  env: ModelEnvironment = process.env,
): ModelRegistry {
  const { models, profile } = buildDefaultProfile(env);
  return validateModelRegistry({
    schemaVersion: 1,
    models: [...models, ...EXAMPLE_MODELS],
    profiles: [profile, EXAMPLE_PROFILE],
  });
}
