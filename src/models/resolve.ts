import {
  ROLE_REQUIRED_CAPABILITY,
  type ModelEnvironment,
  type ModelProfile,
  type ModelRecord,
  type ModelRegistry,
  type ModelRole,
} from "./registry.js";

export const DEFAULT_PROFILE_ID = "default";
export const PROFILE_ENV_VAR = "AGENT_MODEL_PROFILE";

function readEnv(env: ModelEnvironment, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

export class ModelProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelProfileError";
  }
}

export class ModelRoleError extends Error {
  constructor(
    public readonly profileId: string,
    public readonly role: ModelRole,
    message: string,
  ) {
    super(message);
    this.name = "ModelRoleError";
  }
}

export interface ProfileResolutionOptions {
  env?: ModelEnvironment;
  requestedProfile?: string | null;
}

/**
 * Profile selection precedence:
 * 1. an explicitly requested profile (API/runtime request);
 * 2. AGENT_MODEL_PROFILE from env;
 * 3. the `default` profile (built from per-role model env vars and code
 *    fallbacks by buildDefaultProfile).
 *
 * Blank values are treated as unset. Env model overrides (AGENT_MODEL,
 * STRUCTURED_MODEL, VISION_MODEL, AUDIO_TRANSCRIPTION_MODEL) only affect the
 * `default` profile; named profiles keep their static model ids.
 */
export function resolveProfileId(
  registry: ModelRegistry,
  options: ProfileResolutionOptions = {},
): string {
  const env = options.env ?? process.env;
  const selectedId =
    options.requestedProfile?.trim() ||
    readEnv(env, PROFILE_ENV_VAR) ||
    DEFAULT_PROFILE_ID;

  const profile = registry.profiles.find((item) => item.id === selectedId);
  if (!profile) {
    const available = registry.profiles.map((item) => item.id).join(", ");
    throw new ModelProfileError(
      `Unknown model profile "${selectedId}". Available profiles: ${available}.`,
    );
  }

  if (profile.enabled === false) {
    throw new ModelProfileError(`Model profile "${selectedId}" is disabled.`);
  }

  return selectedId;
}

export function resolveProfile(
  registry: ModelRegistry,
  options: ProfileResolutionOptions = {},
): ModelProfile {
  const profileId = resolveProfileId(registry, options);
  const profile = registry.profiles.find((item) => item.id === profileId);
  if (!profile) {
    throw new ModelProfileError(`Unknown model profile "${profileId}".`);
  }
  return profile;
}

/**
 * Resolves the model record for a profile role on demand. Missing optional
 * roles (vision, transcription) or records without the required capability
 * throw here, so tools that are never invoked do not fail at load time.
 */
export function resolveRoleRecord(
  registry: ModelRegistry,
  profile: ModelProfile,
  role: ModelRole,
): ModelRecord {
  const modelId = profile.roles[role];
  if (!modelId) {
    throw new ModelRoleError(
      profile.id,
      role,
      `Model profile "${profile.id}" has no "${role}" model configured.`,
    );
  }

  const record = registry.models.find((model) => model.id === modelId);
  if (!record) {
    throw new ModelRoleError(
      profile.id,
      role,
      `Model profile "${profile.id}" role "${role}" references unknown model "${modelId}".`,
    );
  }

  if (!record.enabled) {
    throw new ModelRoleError(
      profile.id,
      role,
      `Model profile "${profile.id}" role "${role}" references disabled model "${modelId}".`,
    );
  }

  const requiredCapability = ROLE_REQUIRED_CAPABILITY[role];
  if (!record.capabilities.includes(requiredCapability)) {
    throw new ModelRoleError(
      profile.id,
      role,
      `Model profile "${profile.id}" role "${role}" references model "${modelId}" without "${requiredCapability}" capability.`,
    );
  }

  return record;
}
