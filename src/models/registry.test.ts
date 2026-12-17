import { describe, expect, it } from "vitest";
import {
  ModelProfileSchema,
  ModelRecordSchema,
  ModelRegistryError,
  ModelRegistrySchema,
  validateModelRegistry,
  type ModelRecord,
  type ModelRegistry,
} from "./registry.js";

const agentRecord: ModelRecord = {
  id: "agent-model",
  provider: "openrouter",
  model: "test/agent-model",
  capabilities: ["chat"],
  enabled: true,
  params: {
    temperature: 0,
    provider: { sort: "price" },
  },
};

describe("model registry schema", () => {
  it("accepts a registry whose profile covers all roles", () => {
    const result = ModelRegistrySchema.safeParse({
      schemaVersion: 1,
      models: [
        agentRecord,
        {
          id: "structured-model",
          provider: "openrouter",
          model: "test/structured-model",
          capabilities: ["structured"],
          enabled: true,
        },
        {
          id: "vision-model",
          provider: "openrouter",
          model: "test/vision-model",
          capabilities: ["vision"],
          enabled: true,
        },
        {
          id: "transcription-model",
          provider: "openrouter",
          model: "test/transcription-model",
          capabilities: ["transcription"],
          enabled: true,
        },
      ],
      profiles: [
        {
          id: "default",
          roles: {
            agent: "agent-model",
            structured: "structured-model",
            vision: "vision-model",
            transcription: "transcription-model",
          },
        },
      ],
    });

    expect(result.success).toBe(true);
  });

  it("allows a profile with only the mandatory agent role", () => {
    const result = ModelProfileSchema.safeParse({
      id: "minimal",
      roles: { agent: "agent-model" },
    });

    expect(result.success).toBe(true);
  });

  it("requires the agent role on a profile", () => {
    const result = ModelProfileSchema.safeParse({
      id: "no-agent",
      roles: { structured: "structured-model" },
    });

    expect(result.success).toBe(false);
  });

  it("rejects unknown capabilities, providers and schema versions", () => {
    expect(
      ModelRecordSchema.safeParse({
        ...agentRecord,
        capabilities: ["chat", "embeddings"],
      }).success,
    ).toBe(false);

    expect(
      ModelRecordSchema.safeParse({
        ...agentRecord,
        provider: "anthropic",
      }).success,
    ).toBe(false);

    expect(
      ModelRegistrySchema.safeParse({
        schemaVersion: 2,
        models: [],
        profiles: [],
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate capabilities and empty capability lists", () => {
    expect(
      ModelRecordSchema.safeParse({
        ...agentRecord,
        capabilities: ["chat", "chat"],
      }).success,
    ).toBe(false);

    expect(
      ModelRecordSchema.safeParse({
        ...agentRecord,
        capabilities: [],
      }).success,
    ).toBe(false);
  });

  it("rejects blank identifiers and unknown fields", () => {
    expect(
      ModelRecordSchema.safeParse({
        ...agentRecord,
        id: "   ",
      }).success,
    ).toBe(false);

    expect(
      ModelProfileSchema.safeParse({
        id: "default",
        roles: { agent: "agent-model", extra: "other-model" },
      }).success,
    ).toBe(false);

    expect(
      ModelRecordSchema.safeParse({
        ...agentRecord,
        apiKey: "should-not-be-in-registry",
      }).success,
    ).toBe(false);
  });
});

function validRegistry(): ModelRegistry {
  return {
    schemaVersion: 1,
    models: [
      agentRecord,
      {
        id: "structured-model",
        provider: "openrouter",
        model: "test/structured-model",
        capabilities: ["structured"],
        enabled: true,
      },
      {
        id: "vision-model",
        provider: "openrouter",
        model: "test/vision-model",
        capabilities: ["vision"],
        enabled: true,
      },
    ],
    profiles: [
      {
        id: "default",
        roles: {
          agent: "agent-model",
          structured: "structured-model",
          vision: "vision-model",
        },
      },
    ],
  };
}

function registryIssues(input: unknown): string[] {
  try {
    validateModelRegistry(input);
  } catch (error) {
    if (error instanceof ModelRegistryError) {
      return error.issues;
    }
    throw error;
  }
  throw new Error("Expected validateModelRegistry to throw");
}

describe("model registry validation", () => {
  it("returns the parsed registry for a valid input", () => {
    const registry = validateModelRegistry(validRegistry());
    expect(registry.profiles[0]?.id).toBe("default");
  });

  it("reports schema errors with their path", () => {
    const issues = registryIssues({
      ...validRegistry(),
      models: [{ ...agentRecord, model: "" }],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("models.0.model");
  });

  it("rejects duplicate model and profile ids", () => {
    const input = validRegistry();
    input.models.push({ ...agentRecord });
    input.profiles.push({
      id: "default",
      roles: { agent: "agent-model" },
    });

    const issues = registryIssues(input);
    expect(issues).toContain('Duplicate model id "agent-model".');
    expect(issues).toContain('Duplicate profile id "default".');
  });

  it("rejects references to unknown and disabled model records", () => {
    const unknown = validRegistry();
    unknown.profiles[0]!.roles.vision = "missing-model";
    expect(registryIssues(unknown)).toContain(
      'Profile "default" role "vision" references unknown model "missing-model".',
    );

    const disabled = validRegistry();
    disabled.models[1] = { ...disabled.models[1]!, enabled: false };
    expect(registryIssues(disabled)).toContain(
      'Profile "default" role "structured" references disabled model "structured-model".',
    );
  });

  it("rejects role references without the required capability", () => {
    const input = validRegistry();
    input.profiles[0]!.roles.agent = "vision-model";

    expect(registryIssues(input)).toContain(
      'Profile "default" role "agent" references model "vision-model" without "chat" capability.',
    );
  });

  it("rejects an empty profile list and collects all issues", () => {
    const input = validRegistry();
    input.profiles = [];
    expect(registryIssues(input)).toEqual([
      "Registry must define at least one profile.",
    ]);

    const multiple = validRegistry();
    multiple.models.push({ ...agentRecord });
    multiple.profiles[0]!.roles.vision = "missing-model";
    const issues = registryIssues(multiple);
    expect(issues).toHaveLength(2);
  });
});
