import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

import { DEFAULT_PROFILE_ID } from "./models/resolve.js";
import { createBuiltinRegistry } from "./models/builtin.js";
import type {
  ModelEnvironment,
  ModelProfile,
  ModelRecord,
  ModelRegistry,
  ModelRole,
} from "./models/registry.js";
import type {
  ProviderCredentials,
  TranscriberOptions,
} from "./models/provider.js";
import {
  ModelRoleError,
  resolveProfile,
  resolveRoleRecord,
} from "./models/resolve.js";
import { getProviderAdapter } from "./providers/index.js";
import { TranscriptionError } from "./tools/ports.js";
import type { Transcriber, VisionModelFactory } from "./tools/ports.js";

export type ChatModelRole = Exclude<ModelRole, "transcription">;

/**
 * Credentials are read from env only in the composition root. The registry
 * and client-facing data never contain secrets.
 */
export function readProviderCredentials(
  env: ModelEnvironment = process.env,
): ProviderCredentials {
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  return {
    openrouter: apiKey ? { apiKey } : {},
  };
}

export interface ProfileRuntime {
  readonly registry: ModelRegistry;
  readonly profile: ModelProfile;
  readonly credentials: ProviderCredentials;
  resolveRecord(role: ModelRole): ModelRecord;
  createChatModel(role: ChatModelRole): BaseChatModel;
  createVisionModelFactory(): VisionModelFactory;
  createTranscriber(options?: TranscriberOptions): Transcriber;
}

function mapVisionError(error: unknown, profile: ModelProfile): never {
  if (
    error instanceof ModelRoleError &&
    error.role === "vision" &&
    profile.id === DEFAULT_PROFILE_ID &&
    profile.roles.vision === undefined
  ) {
    throw new Error("VISION_MODEL is not configured.");
  }
  throw error;
}

function mapTranscriptionError(
  error: unknown,
  profile: ModelProfile,
): TranscriptionError {
  if (error instanceof ModelRoleError) {
    if (
      profile.id === DEFAULT_PROFILE_ID &&
      profile.roles.transcription === undefined
    ) {
      return new TranscriptionError(
        "CONFIG_ERROR",
        "AUDIO_TRANSCRIPTION_MODEL is not configured.",
      );
    }
    return new TranscriptionError("CONFIG_ERROR", error.message);
  }
  if (error instanceof TranscriptionError) {
    return error;
  }
  throw error;
}

export function createProfileRuntime(
  registry: ModelRegistry,
  profile: ModelProfile,
  credentials: ProviderCredentials,
): ProfileRuntime {
  const resolveRecord = (role: ModelRole): ModelRecord =>
    resolveRoleRecord(registry, profile, role);

  const createChatModel = (role: ChatModelRole): BaseChatModel => {
    try {
      const record = resolveRoleRecord(registry, profile, role);
      return getProviderAdapter(record.provider).createChatModel(
        record,
        credentials,
      );
    } catch (error) {
      if (role === "vision") {
        return mapVisionError(error, profile);
      }
      throw error;
    }
  };

  const createVisionModelFactory = (): VisionModelFactory => () =>
    createChatModel("vision");

  const createTranscriber = (
    options: TranscriberOptions = {},
  ): Transcriber => {
    return async (input) => {
      let record: ModelRecord;
      try {
        record = resolveRoleRecord(registry, profile, "transcription");
      } catch (error) {
        throw mapTranscriptionError(error, profile);
      }

      const transcriber = getProviderAdapter(record.provider).createTranscriber(
        record,
        credentials,
        options,
      );
      return transcriber(input);
    };
  };

  return {
    registry,
    profile,
    credentials,
    resolveRecord,
    createChatModel,
    createVisionModelFactory,
    createTranscriber,
  };
}

/**
 * Resolves the selected profile from env (or an explicit request) and builds
 * the runtime composition for it. Model construction stays lazy except for
 * chat roles the caller asks for.
 */
export function loadProfileRuntime(
  env: ModelEnvironment = process.env,
  requestedProfile?: string,
): ProfileRuntime {
  const registry = createBuiltinRegistry(env);
  const profile = resolveProfile(registry, { env, requestedProfile });
  return createProfileRuntime(
    registry,
    profile,
    readProviderCredentials(env),
  );
}
