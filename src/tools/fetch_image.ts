import {
  createProfileRuntimeResolver,
  readProfileIdFromRuntime,
} from "../composition.js";
import { readPositiveInt } from "../lib/attachment-download.js";
import { wrapVisionModelForTelemetry } from "../telemetry/instrumentation.js";
import { httpAttachmentReader } from "./attachment-reader.js";
import { createFetchImageTool } from "./fetch_image.tool.js";

/**
 * Application wiring for fetch_image. This composition root combines the
 * portable tool with environment settings, a per-invocation profile runtime
 * (derived from the persisted thread profileId) and the HTTP attachment
 * adapter.
 */
const resolveProfileRuntime = createProfileRuntimeResolver(process.env);

export const fetchImage = createFetchImageTool(
  {
    attachments: httpAttachmentReader,
    getVisionModel: (runtime) => {
      const profileRuntime = resolveProfileRuntime(
        readProfileIdFromRuntime(runtime),
      );
      let provider: string | undefined;
      let model: string | undefined;
      try {
        const record = profileRuntime.resolveRecord("vision");
        provider = record.provider;
        model = record.model;
      } catch {
        // Keep the existing lazy configuration error from the model factory.
      }
      const visionModel = profileRuntime.createVisionModelFactory()();
      return wrapVisionModelForTelemetry(visionModel, {
        runtime,
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
      });
    },
  },
  {
    maxBytes: readPositiveInt("FETCH_FILE_MAX_BYTES", 15 * 1024 * 1024),
    timeoutMs: readPositiveInt("FETCH_FILE_TIMEOUT_MS", 15_000),
  },
);
