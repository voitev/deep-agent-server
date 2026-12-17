import { z } from "zod";

export const MODEL_CAPABILITIES = [
  "chat",
  "structured",
  "vision",
  "transcription",
] as const;

export const MODEL_PROVIDERS = ["openrouter"] as const;

export const MODEL_ROLES = [
  "agent",
  "structured",
  "vision",
  "transcription",
] as const;

export const ModelCapabilitySchema = z.enum(MODEL_CAPABILITIES);
export const ModelProviderSchema = z.enum(MODEL_PROVIDERS);

export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;
export type ModelProvider = z.infer<typeof ModelProviderSchema>;
export type ModelRole = (typeof MODEL_ROLES)[number];
export type ModelEnvironment = Readonly<Record<string, string | undefined>>;

/**
 * Each profile role requires a matching capability on the referenced model
 * record. Cross-reference and capability checks run when the registry is
 * loaded, not in this shape schema.
 */
export const ROLE_REQUIRED_CAPABILITY: Record<ModelRole, ModelCapability> = {
  agent: "chat",
  structured: "structured",
  vision: "vision",
  transcription: "transcription",
};

export const ModelParamsSchema = z.strictObject({
  temperature: z.number().min(0).optional(),
  provider: z
    .strictObject({
      sort: z.string().trim().min(1).optional(),
    })
    .optional(),
});

export const ModelRecordSchema = z.strictObject({
  id: z.string().trim().min(1),
  provider: ModelProviderSchema,
  model: z.string().trim().min(1),
  capabilities: z
    .array(ModelCapabilitySchema)
    .min(1)
    .refine((capabilities) => new Set(capabilities).size === capabilities.length, {
      message: "capabilities must not contain duplicates",
    }),
  enabled: z.boolean(),
  params: ModelParamsSchema.optional(),
});

/**
 * Role assignments for a profile. Only `agent` is mandatory; missing
 * structured/vision/transcription roles are allowed and fail lazily when the
 * role is actually used (for example, fetch_image without VISION_MODEL).
 */
export const ProfileRolesSchema = z.strictObject({
  agent: z.string().trim().min(1),
  structured: z.string().trim().min(1).optional(),
  vision: z.string().trim().min(1).optional(),
  transcription: z.string().trim().min(1).optional(),
});

export const ModelProfileSchema = z.strictObject({
  id: z.string().trim().min(1),
  roles: ProfileRolesSchema,
  enabled: z.boolean().optional(),
});

export const ModelRegistrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  models: z.array(ModelRecordSchema),
  profiles: z.array(ModelProfileSchema),
});

export type ModelParams = z.infer<typeof ModelParamsSchema>;
export type ModelRecord = z.infer<typeof ModelRecordSchema>;
export type ProfileRoles = z.infer<typeof ProfileRolesSchema>;
export type ModelProfile = z.infer<typeof ModelProfileSchema>;
export type ModelRegistry = z.infer<typeof ModelRegistrySchema>;

export class ModelRegistryError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid model registry:\n- ${issues.join("\n- ")}`);
    this.name = "ModelRegistryError";
  }
}

/**
 * Parses and cross-validates a registry: schema shape, duplicate ids, profile
 * references to missing/disabled model records and role capability matches.
 * Missing optional roles are allowed; the agent role is required by the shape
 * schema. Errors list every problem at once.
 */
export function validateModelRegistry(input: unknown): ModelRegistry {
  const parsed = ModelRegistrySchema.safeParse(input);
  if (!parsed.success) {
    throw new ModelRegistryError(
      parsed.error.issues.map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${path}: ${issue.message}`;
      }),
    );
  }

  const registry = parsed.data;
  const issues: string[] = [];

  if (registry.profiles.length === 0) {
    issues.push("Registry must define at least one profile.");
  }

  const modelsById = new Map<string, ModelRecord>();
  for (const model of registry.models) {
    if (modelsById.has(model.id)) {
      issues.push(`Duplicate model id "${model.id}".`);
      continue;
    }
    modelsById.set(model.id, model);
  }

  const profileIds = new Set<string>();
  for (const profile of registry.profiles) {
    if (profileIds.has(profile.id)) {
      issues.push(`Duplicate profile id "${profile.id}".`);
    } else {
      profileIds.add(profile.id);
    }

    for (const role of MODEL_ROLES) {
      const modelId = profile.roles[role];
      if (modelId === undefined) {
        if (role === "agent") {
          issues.push(
            `Profile "${profile.id}" is missing mandatory role "agent".`,
          );
        }
        continue;
      }

      const model = modelsById.get(modelId);
      if (!model) {
        issues.push(
          `Profile "${profile.id}" role "${role}" references unknown model "${modelId}".`,
        );
        continue;
      }

      if (!model.enabled) {
        issues.push(
          `Profile "${profile.id}" role "${role}" references disabled model "${modelId}".`,
        );
        continue;
      }

      const requiredCapability = ROLE_REQUIRED_CAPABILITY[role];
      if (!model.capabilities.includes(requiredCapability)) {
        issues.push(
          `Profile "${profile.id}" role "${role}" references model "${modelId}" without "${requiredCapability}" capability.`,
        );
      }
    }
  }

  if (issues.length > 0) {
    throw new ModelRegistryError(issues);
  }

  return registry;
}
