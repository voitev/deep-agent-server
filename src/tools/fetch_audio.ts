import {
  createProfileRuntimeResolver,
  readProfileIdFromRuntime,
} from "../composition.js";
import { readPositiveInt } from "../lib/attachment-download.js";
import { transcribeWithTelemetry } from "../telemetry/instrumentation.js";
import { httpAttachmentReader } from "./attachment-reader.js";
import { createFetchAudioTool } from "./fetch_audio.tool.js";

/**
 * Application wiring for fetch_audio. This composition root combines the
 * portable tool with environment settings, a per-invocation profile runtime
 * (derived from the persisted thread profileId) and the HTTP attachment
 * reader. Provider specifics stay behind the provider port.
 */
const fetchMaxBytes = readPositiveInt(
  "FETCH_FILE_MAX_BYTES",
  15 * 1024 * 1024,
);
const audioMaxBytes = readPositiveInt("AUDIO_MAX_BYTES", 10 * 1024 * 1024);
const transcriptionTimeoutMs = readPositiveInt(
  "AUDIO_TRANSCRIPTION_TIMEOUT_MS",
  120_000,
);

const resolveProfileRuntime = createProfileRuntimeResolver(process.env);

export const fetchAudio = createFetchAudioTool(
  {
    attachments: httpAttachmentReader,
    transcribe: async (input, runtime) => {
      const profileRuntime = resolveProfileRuntime(
        readProfileIdFromRuntime(runtime),
      );
      let provider: string | undefined;
      let model: string | undefined;
      try {
        const record = profileRuntime.resolveRecord("transcription");
        provider = record.provider;
        model = record.model;
      } catch {
        // The transcriber preserves the existing lazy configuration error.
      }
      return transcribeWithTelemetry({
        transcriber: profileRuntime.createTranscriber({
          timeoutMs: transcriptionTimeoutMs,
        }),
        input,
        runtime,
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
      });
    },
  },
  {
    maxBytes: Math.min(audioMaxBytes, fetchMaxBytes),
    timeoutMs: readPositiveInt("FETCH_FILE_TIMEOUT_MS", 15_000),
  },
);
