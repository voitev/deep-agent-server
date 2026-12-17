import { z } from "zod";
import { StateSchema } from "@langchain/langgraph";
import type { ModelProfile, ModelRecord } from "./registry.js";
import { createBuiltinRegistry } from "./builtin.js";
import { resolveProfile, resolveRoleRecord } from "./resolve.js";
import type { ModelEnvironment } from "./registry.js";

/**
 * State schema fields for model profile persistence.
 * These are stored in the checkpoint and survive HITL resume.
 */
const ModelProfileStateFields = {
  /** The selected profile ID */
  profileId: z.string().trim().min(1).optional(),
  /** Resolved model records per role for debugging/lab */
  resolvedModels: z
    .object({
      agent: z
        .object({
          id: z.string(),
          provider: z.string(),
          model: z.string(),
        })
        .optional(),
      structured: z
        .object({
          id: z.string(),
          provider: z.string(),
          model: z.string(),
        })
        .optional(),
      vision: z
        .object({
          id: z.string(),
          provider: z.string(),
          model: z.string(),
        })
        .optional(),
      transcription: z
        .object({
          id: z.string(),
          provider: z.string(),
          model: z.string(),
        })
        .optional(),
    })
    .optional(),
};

export const ModelProfileState = new StateSchema(ModelProfileStateFields);
export type ModelProfileStateType = typeof ModelProfileState.State;
export type ModelProfileStateUpdate = typeof ModelProfileState.Update;

/**
 * Context schema for initial profile selection.
 * This is NOT persisted - only used for the first run to select the profile.
 */
const ModelProfileContextFields = {
  /** Explicitly requested profile ID (from API/submit config) */
  requestedProfile: z.string().trim().min(1).optional(),
};

export const ModelProfileContext = new StateSchema(ModelProfileContextFields);
export type ModelProfileContextType = typeof ModelProfileContext.State;
export type ModelProfileContextUpdate = typeof ModelProfileContext.Update;

/**
 * Builds the initial state from context/env.
 * Called in beforeAgent hook to populate profileId and resolvedModels.
 */
export function buildInitialProfileState(
  env: ModelEnvironment,
  context: { requestedProfile?: string } | undefined,
): Partial<ModelProfileStateType> {
  const registry = createBuiltinRegistry(env);
  const profile = resolveProfile(registry, {
    env,
    requestedProfile: context?.requestedProfile,
  });

  const resolvedModels: ModelProfileStateType["resolvedModels"] = {};

  for (const role of ["agent", "structured", "vision", "transcription"] as const) {
    try {
      const record = resolveRoleRecord(registry, profile, role);
      resolvedModels[role] = {
        id: record.id,
        provider: record.provider,
        model: record.model,
      };
    } catch {
      // Optional roles may not be configured; skip silently
    }
  }

  return {
    profileId: profile.id,
    resolvedModels,
  };
}

/**
 * Validates that the requested profile matches the persisted one.
 * Throws if trying to change profile mid-thread.
 */
export function validateProfileConsistency(
  persistedProfileId: string | undefined,
  requestedProfile: string | undefined,
): void {
  if (!persistedProfileId) {
    // First run in this thread - no validation needed
    return;
  }

  if (requestedProfile && requestedProfile !== persistedProfileId) {
    throw new Error(
      `Cannot change model profile mid-thread. Thread is bound to profile "${persistedProfileId}", ` +
        `but profile "${requestedProfile}" was requested. Start a new thread for a different profile.`,
    );
  }
}
