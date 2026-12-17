import { createMiddleware } from "langchain";
import { z } from "zod";

import { ModelProfileState, buildInitialProfileState } from "../models/agent-schema.js";
import { loadProfileRuntime } from "../composition.js";
import type { ProfileRuntime } from "../composition.js";
import type { ModelEnvironment } from "../models/registry.js";

/** Context schema for initial profile selection (Zod, not persisted). */
const ModelProfileContextSchema = z.object({
  requestedProfile: z.string().trim().min(1).optional(),
});

/**
 * Creates a map of profile ID to ProfileRuntime for the current process.
 * This is built once at startup and shared across all runs.
 * Uses process.env for credentials (secrets), and the passed env for model config.
 */
function createProfileRuntimeMap(modelEnv: ModelEnvironment): Map<string, ProfileRuntime> {
  // Use process.env for credentials, modelEnv for model configuration
  const credentialsEnv = { ...process.env, ...modelEnv } as ModelEnvironment;
  const registry = loadProfileRuntime(credentialsEnv).registry;
  const cache = new Map<string, ProfileRuntime>();

  for (const profile of registry.profiles) {
    cache.set(profile.id, loadProfileRuntime(credentialsEnv, profile.id));
  }

  return cache;
}

/**
 * Middleware that swaps the model based on the persisted profileId in state.
 * Uses wrapModelCall to replace the model at invocation time.
 */
export function createModelProfileMiddleware(modelEnv: ModelEnvironment = process.env) {
  const profileRuntimes = createProfileRuntimeMap(modelEnv);

  function getProfileRuntime(profileId: string): ProfileRuntime {
    return profileRuntimes.get(profileId) ?? profileRuntimes.get("default")!;
  }

  return createMiddleware({
    name: "modelProfile",
    stateSchema: ModelProfileState,
    contextSchema: ModelProfileContextSchema,
    beforeAgent: async (state, runtime) => {
      // Initialize profile state on first run
      if (!state.profileId) {
        const context = runtime.context as { requestedProfile?: string } | undefined;
        // Use modelEnv for profile selection (AGENT_MODEL_PROFILE, AGENT_MODEL, etc.)
        const initialState = buildInitialProfileState(modelEnv, context ?? {});

        return {
          ...initialState,
        };
      }

      // Validate profile consistency on resume
      const requestedProfile = (runtime.context as { requestedProfile?: string } | undefined)?.requestedProfile;
      if (requestedProfile && requestedProfile !== state.profileId) {
        throw new Error(
          `Cannot change model profile mid-thread. Thread is bound to profile "${state.profileId}", ` +
            `but profile "${requestedProfile}" was requested. Start a new thread for a different profile.`,
        );
      }

      return undefined; // No state changes needed
    },
    wrapModelCall: async (request, handler) => {
      const profileId = request.state.profileId ?? "default";
      const profileRuntime = getProfileRuntime(profileId);

      // Get the chat model for the agent role
      const model = profileRuntime.createChatModel("agent");

      // Call the model with the swapped model
      return handler({
        ...request,
        model,
      });
    },
  });
}
