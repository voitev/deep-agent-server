import {
  createProfileRuntimeResolver,
  readProfileIdFromRuntime,
} from "../composition.js";
import { readPositiveInt } from "../lib/attachment-download.js";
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
    getVisionModel: (runtime) =>
      resolveProfileRuntime(
        readProfileIdFromRuntime(runtime),
      ).createVisionModelFactory()(),
  },
  {
    maxBytes: readPositiveInt("FETCH_FILE_MAX_BYTES", 15 * 1024 * 1024),
    timeoutMs: readPositiveInt("FETCH_FILE_TIMEOUT_MS", 15_000),
  },
);
