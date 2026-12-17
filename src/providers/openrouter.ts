import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatOpenRouter } from "@langchain/openrouter";

import type {
  ModelProviderAdapter,
  ProviderCredentials,
  TranscriberOptions,
} from "../models/provider.js";
import type { ModelRecord } from "../models/registry.js";
import { createOpenRouterTranscriber } from "../services/transcription.js";
import type { Transcriber } from "../tools/ports.js";

function requireApiKey(credentials: ProviderCredentials): string {
  const apiKey = credentials.openrouter?.apiKey?.trim();
  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is not configured.");
  }
  return apiKey;
}

export const openRouterProvider: ModelProviderAdapter = {
  provider: "openrouter",

  createChatModel(
    record: ModelRecord,
    credentials: ProviderCredentials,
  ): BaseChatModel {
    const params = record.params;
    return new ChatOpenRouter({
      model: record.model,
      apiKey: requireApiKey(credentials),
      ...(params?.temperature !== undefined
        ? { temperature: params.temperature }
        : {}),
      ...(params?.provider !== undefined
        ? { modelKwargs: { provider: params.provider } }
        : {}),
    });
  },

  createTranscriber(
    record: ModelRecord,
    credentials: ProviderCredentials,
    options: TranscriberOptions = {},
  ): Transcriber {
    return createOpenRouterTranscriber({
      model: record.model,
      apiKey: credentials.openrouter?.apiKey,
      timeoutMs: options.timeoutMs,
    });
  },
};
