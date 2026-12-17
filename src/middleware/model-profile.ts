import { createMiddleware } from "langchain";

import {
  ModelProfileContextSchema,
  ModelProfileState,
  buildInitialProfileState,
  readRequestedProfile,
  validateProfileConsistency,
} from "../models/agent-schema.js";
import { createProfileRuntimeResolver } from "../composition.js";
import type { ModelEnvironment } from "../models/registry.js";

/**
 * Creates middleware that swaps the model based on the persisted profileId in
 * state. Uses wrapModelCall to replace the model at invocation time.
 */
export function createModelProfileMiddleware(modelEnv: ModelEnvironment = process.env) {
  // Process env supplies credentials; modelEnv supplies profile/model config.
  const getProfileRuntime = createProfileRuntimeResolver(modelEnv, {
    ...process.env,
    ...modelEnv,
  });

  return createMiddleware({
    name: "modelProfile",
    stateSchema: ModelProfileState,
    contextSchema: ModelProfileContextSchema,
    beforeAgent: async (state, runtime) => {
      const requestedProfile = readRequestedProfile(runtime);

      // Initialize profile state on first run
      if (!state.profileId) {
        return {
          ...buildInitialProfileState(
            modelEnv,
            requestedProfile ? { requestedProfile } : undefined,
          ),
        };
      }

      // Validate profile consistency on resume / subsequent runs
      validateProfileConsistency(state.profileId, requestedProfile);
      return undefined; // No state changes needed
    },
    wrapModelCall: async (request, handler) => {
      const profileRuntime = getProfileRuntime(request.state.profileId);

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
