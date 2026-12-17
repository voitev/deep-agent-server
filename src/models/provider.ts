import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

import type { Transcriber } from "../tools/ports.js";
import type { ModelProvider, ModelRecord } from "./registry.js";

/**
 * Provider credentials are assembled by the composition root from env. They
 * never live in the registry and are never logged.
 */
export interface ProviderCredentials {
  openrouter?: {
    apiKey?: string;
  };
}

export interface TranscriberOptions {
  timeoutMs?: number;
}

/**
 * Port for model providers. Chat, vision and structured roles all use chat
 * models; transcription uses a Transcriber. Adapters translate registry
 * records and credentials into runtime objects without reading env.
 */
export interface ModelProviderAdapter {
  readonly provider: ModelProvider;
  createChatModel(
    record: ModelRecord,
    credentials: ProviderCredentials,
  ): BaseChatModel;
  createTranscriber(
    record: ModelRecord,
    credentials: ProviderCredentials,
    options?: TranscriberOptions,
  ): Transcriber;
}
