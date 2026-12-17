import {
  createProfileRuntimeResolver,
  readProfileIdFromRuntime,
} from "../composition.js";
import { readPositiveInt } from "../lib/attachment-download.js";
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
    transcribe: (input, runtime) =>
      resolveProfileRuntime(readProfileIdFromRuntime(runtime)).createTranscriber(
        { timeoutMs: transcriptionTimeoutMs },
      )(input),
  },
  {
    maxBytes: Math.min(audioMaxBytes, fetchMaxBytes),
    timeoutMs: readPositiveInt("FETCH_FILE_TIMEOUT_MS", 15_000),
  },
);
