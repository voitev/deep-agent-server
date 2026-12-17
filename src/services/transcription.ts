import { TextDecoder } from "node:util";
import { z } from "zod";

import { TranscriptionError } from "../tools/ports.js";
import type {
  TranscribeAudioInput,
  TranscribeAudioResult,
  Transcriber,
  TranscriptionErrorCode,
} from "../tools/ports.js";

export { TranscriptionError };
export type {
  TranscribeAudioInput,
  TranscribeAudioResult,
  Transcriber,
  TranscriptionErrorCode,
};

const OPENROUTER_TRANSCRIPTIONS_URL =
  "https://openrouter.ai/api/v1/audio/transcriptions";

// OpenRouter limits base64 JSON uploads to roughly the same 25 MB multipart cap.
const MAX_PROVIDER_BODY_BYTES = 25 * 1024 * 1024;
const MAX_PROVIDER_RESPONSE_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

const SttResponseSchema = z
  .object({
    text: z.string(),
    language: z.string().optional(),
    duration: z.number().nonnegative().optional(),
    usage: z
      .object({
        seconds: z.number().nonnegative().optional(),
        total_tokens: z.number().nonnegative().optional(),
        cost: z.number().nonnegative().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export interface OpenRouterTranscriberConfig {
  model: string;
  apiKey?: string;
  timeoutMs?: number;
}

function extractProviderMessage(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as {
      error?: { message?: unknown } | string;
    };

    if (typeof parsed.error === "string") {
      return parsed.error.slice(0, 300);
    }
    if (
      parsed.error &&
      typeof parsed.error === "object" &&
      typeof parsed.error.message === "string"
    ) {
      return parsed.error.message.slice(0, 300);
    }
  } catch {
    // Fall through to the raw body.
  }

  return raw.slice(0, 300);
}

function providerErrorMessage(status: number, raw: string, model: string): string {
  switch (status) {
    case 400:
      return "The audio could not be transcribed (unsupported format or invalid audio).";
    case 401:
    case 403:
      return "Audio transcription is not authorized. Check OPENROUTER_API_KEY.";
    case 402:
      return "Audio transcription is unavailable: insufficient OpenRouter credits.";
    case 404:
      return `Audio transcription model "${model}" is unavailable.`;
    case 429:
      return "Audio transcription is rate limited. Try again shortly.";
    case 502:
      return "The transcription provider failed. Try again.";
    default: {
      const details = extractProviderMessage(raw);
      return details
        ? `Audio transcription failed (${status}): ${details}`
        : `Audio transcription failed (${status}).`;
    }
  }
}

async function readResponseText(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
): Promise<string> {
  if (!response.body) {
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > maxBytes) {
      throw new TranscriptionError(
        "PROVIDER_ERROR",
        "The transcription response is too large.",
      );
    }
    return new TextDecoder().decode(arrayBuffer);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }

      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new TranscriptionError(
          "PROVIDER_ERROR",
          "The transcription response is too large.",
        );
      }

      text += decoder.decode(value, { stream: true });
    }

    text += decoder.decode();
    return text;
  } catch (error) {
    if (error instanceof TranscriptionError) {
      throw error;
    }
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new TranscriptionError(
        "TIMEOUT",
        `Audio transcription timed out after ${timeoutMs} ms.`,
      );
    }
    throw new TranscriptionError("PROVIDER_ERROR", "Audio transcription failed.");
  } finally {
    reader.releaseLock();
  }
}

/**
 * Builds the OpenRouter speech-to-text adapter for one registry record. The
 * model and credentials are captured at construction; missing configuration
 * fails lazily when the transcriber is invoked. No env reads happen here.
 */
export function createOpenRouterTranscriber(
  config: OpenRouterTranscriberConfig,
): Transcriber {
  return async (input: TranscribeAudioInput): Promise<TranscribeAudioResult> => {
    const model = config.model.trim();
    if (!model) {
      throw new TranscriptionError(
        "CONFIG_ERROR",
        "AUDIO_TRANSCRIPTION_MODEL is not configured.",
      );
    }

    const apiKey = config.apiKey?.trim();
    if (!apiKey) {
      throw new TranscriptionError(
        "CONFIG_ERROR",
        "OPENROUTER_API_KEY is not configured.",
      );
    }

    const timeoutMs =
      config.timeoutMs && config.timeoutMs > 0
        ? config.timeoutMs
        : DEFAULT_TIMEOUT_MS;

    const base64Audio = input.audio.toString("base64");
    const requestBody = JSON.stringify({
      model,
      input_audio: {
        data: base64Audio,
        format: input.format,
      },
      ...(input.language ? { language: input.language } : {}),
      ...(input.prompt?.trim() ? { prompt: input.prompt.trim() } : {}),
    });

    if (Buffer.byteLength(requestBody, "utf8") > MAX_PROVIDER_BODY_BYTES) {
      throw new TranscriptionError(
        "TOO_LARGE",
        "Audio is too large to transcribe.",
      );
    }

    const startedAt = Date.now();
    let response: Response;
    try {
      response = await fetch(OPENROUTER_TRANSCRIPTIONS_URL, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: requestBody,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
      ) {
        throw new TranscriptionError(
          "TIMEOUT",
          `Audio transcription timed out after ${timeoutMs} ms.`,
        );
      }
      throw new TranscriptionError("PROVIDER_ERROR", "Audio transcription failed.");
    }

    const contentLength = Number(response.headers.get("content-length"));
    if (
      Number.isFinite(contentLength) &&
      contentLength > MAX_PROVIDER_RESPONSE_BYTES
    ) {
      throw new TranscriptionError(
        "PROVIDER_ERROR",
        "The transcription response is too large.",
      );
    }

    const raw = await readResponseText(
      response,
      MAX_PROVIDER_RESPONSE_BYTES,
      timeoutMs,
    );

    if (!response.ok) {
      throw new TranscriptionError(
        "PROVIDER_ERROR",
        providerErrorMessage(response.status, raw, model),
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new TranscriptionError(
        "PROVIDER_ERROR",
        "OpenRouter returned an invalid JSON response.",
      );
    }

    const parsed = SttResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new TranscriptionError(
        "PROVIDER_ERROR",
        "OpenRouter returned an unexpected transcription response.",
      );
    }

    const text = parsed.data.text.trim();
    if (!text) {
      throw new TranscriptionError(
        "EMPTY_TRANSCRIPT",
        "The audio did not contain recognizable speech.",
      );
    }

    const usage = parsed.data.usage
      ? {
          ...(parsed.data.usage.seconds !== undefined
            ? { seconds: parsed.data.usage.seconds }
            : {}),
          ...(parsed.data.usage.cost !== undefined
            ? { cost: parsed.data.usage.cost }
            : {}),
          ...(parsed.data.usage.total_tokens !== undefined
            ? { totalTokens: parsed.data.usage.total_tokens }
            : {}),
        }
      : undefined;

    console.log(
      `[fetch_audio] Transcribed ${input.audio.length} bytes (${input.format}) ` +
        `with ${model} in ${Date.now() - startedAt} ms`,
    );

    return {
      text,
      ...(parsed.data.language ? { language: parsed.data.language } : {}),
      ...(parsed.data.duration !== undefined
        ? { durationSeconds: parsed.data.duration }
        : {}),
      model,
      ...(usage ? { usage } : {}),
    };
  };
}
