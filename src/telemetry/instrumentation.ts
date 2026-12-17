import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

import type {
  TranscribeAudioInput,
  TranscribeAudioResult,
  Transcriber,
} from "../tools/ports.js";
import {
  defaultTelemetryRegistry,
  type TelemetryCollector,
  type TelemetryRegistry,
} from "./collector.js";
import {
  extractMessageText,
  extractTextContent,
  messageRole,
  readThreadIdFromRuntime,
  tokenUsageFromMetadata,
} from "./content.js";
import { classifyTelemetryError } from "./errors.js";

function getCollector(
  runtime: unknown,
  registry: TelemetryRegistry,
): TelemetryCollector | undefined {
  const threadId = readThreadIdFromRuntime(runtime);
  return threadId ? registry.getCollector(threadId) : undefined;
}

function extractLastHumanText(input: unknown): string {
  const messages = Array.isArray(input) ? input : [input];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (messageRole(message) === "user") {
      return extractMessageText(message);
    }
  }
  return messages.map(extractMessageText).join("\n");
}

export interface VisionTelemetryParams {
  runtime: unknown;
  provider?: string;
  model?: string;
  registry?: TelemetryRegistry;
}

/**
 * Wraps a vision model's `invoke` so the vision call is recorded in the active
 * run segment. The returned object preserves the BaseChatModel interface used
 * by the portable tool.
 */
export function wrapVisionModelForTelemetry(
  model: BaseChatModel,
  params: VisionTelemetryParams,
): BaseChatModel {
  const registry = params.registry ?? defaultTelemetryRegistry;
  const collector = getCollector(params.runtime, registry);
  if (!collector) {
    return model;
  }

  return new Proxy(model, {
    get(target, property, receiver) {
      if (property === "invoke") {
        return async (input: unknown, config?: unknown) => {
          const startedAtMs = collector.currentTimeMs();
          const task = extractLastHumanText(input);
          try {
            const result = await (
              target as unknown as {
                invoke(input: unknown, config?: unknown): Promise<unknown>;
              }
            ).invoke(input, config);
            const endedAtMs = collector.currentTimeMs();
            const responseRecord =
              result && typeof result === "object"
                ? (result as { content?: unknown; usage_metadata?: unknown })
                : undefined;
            collector.recordVisionCall({
              provider: params.provider,
              model: params.model,
              task,
              responseText: extractTextContent(responseRecord?.content),
              usage: tokenUsageFromMetadata(responseRecord?.usage_metadata),
              startedAtMs,
              endedAtMs,
              status: "success",
            });
            return result;
          } catch (error) {
            const endedAtMs = collector.currentTimeMs();
            const classified = classifyTelemetryError(error);
            collector.recordVisionCall({
              provider: params.provider,
              model: params.model,
              task,
              startedAtMs,
              endedAtMs,
              status: classified.status,
              errorCode: classified.code,
              errorMessage: classified.message,
            });
            if (classified.status === "cancelled") {
              collector.recordCancellation({
                reason: "vision_call_cancelled",
                message: classified.message,
                atMs: endedAtMs,
              });
            } else {
              collector.recordError({
                source: "vision",
                name: classified.name,
                code: classified.code,
                message: classified.message,
                status: classified.status,
                atMs: startedAtMs,
                durationMs: endedAtMs - startedAtMs,
              });
            }
            throw error;
          }
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as BaseChatModel;
}

export interface TranscriptionTelemetryParams {
  transcriber: Transcriber;
  input: TranscribeAudioInput;
  runtime?: unknown;
  provider?: string;
  model?: string;
  registry?: TelemetryRegistry;
}

/**
 * Runs a transcription through the port and records its call/usage before the
 * result is returned to the portable tool. The tool's own output contract is
 * not modified.
 */
export async function transcribeWithTelemetry(
  params: TranscriptionTelemetryParams,
): Promise<TranscribeAudioResult> {
  const registry = params.registry ?? defaultTelemetryRegistry;
  const collector = getCollector(params.runtime, registry);
  if (!collector) {
    return params.transcriber(params.input, params.runtime);
  }

  const startedAtMs = collector.currentTimeMs();
  try {
    const result = await params.transcriber(params.input, params.runtime);
    const endedAtMs = collector.currentTimeMs();
    const usage =
      result.usage &&
      (result.usage.seconds !== undefined || result.usage.totalTokens !== undefined)
        ? {
            ...(result.usage.seconds !== undefined
              ? { seconds: result.usage.seconds }
              : {}),
            ...(result.usage.totalTokens !== undefined
              ? { totalTokens: result.usage.totalTokens }
              : {}),
          }
        : undefined;
    collector.recordTranscriptionCall({
      provider: params.provider,
      model: result.model ?? params.model,
      format: params.input.format,
      language: result.language,
      requestedLanguage: params.input.language,
      audioDurationSeconds: result.durationSeconds,
      usage,
      text: result.text,
      startedAtMs,
      endedAtMs,
      status: "success",
    });
    return result;
  } catch (error) {
    const endedAtMs = collector.currentTimeMs();
    const classified = classifyTelemetryError(error);
    collector.recordTranscriptionCall({
      provider: params.provider,
      model: params.model,
      format: params.input.format,
      requestedLanguage: params.input.language,
      text: "",
      startedAtMs,
      endedAtMs,
      status: classified.status,
      errorCode: classified.code,
      errorMessage: classified.message,
    });
    if (classified.status === "cancelled") {
      collector.recordCancellation({
        reason: "transcription_cancelled",
        message: classified.message,
        atMs: endedAtMs,
      });
    } else {
      collector.recordError({
        source: "transcription",
        name: classified.name,
        code: classified.code,
        message: classified.message,
        status: classified.status,
        atMs: startedAtMs,
        durationMs: endedAtMs - startedAtMs,
      });
    }
    throw error;
  }
}
