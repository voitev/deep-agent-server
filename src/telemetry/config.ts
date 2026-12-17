import {
  DEFAULT_TELEMETRY_PREVIEW_LIMIT,
  TelemetryContentModeSchema,
  type TelemetryContentMode,
} from "./schema.js";
import {
  ConsoleRunLogSink,
  JsonlFileRunLogSink,
  type RunLogSink,
} from "./sinks.js";

export type TelemetrySinkMode = "console" | "jsonl" | "both" | "off";

export interface TelemetryConfig {
  sink: TelemetrySinkMode;
  jsonlPath?: string;
  contentMode: TelemetryContentMode;
  previewLimit: number;
}

export class TelemetryConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelemetryConfigError";
  }
}

function readTrimmed(
  env: Record<string, string | undefined>,
  name: string,
): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function parseSinkMode(
  raw: string | undefined,
  jsonlPath: string | undefined,
): TelemetrySinkMode {
  if (raw === undefined) {
    // Setting only RUN_TELEMETRY_JSONL_PATH opts into file logging while
    // keeping the default console sink.
    return jsonlPath ? "both" : "console";
  }
  const normalized = raw.toLowerCase();
  if (
    normalized === "console" ||
    normalized === "jsonl" ||
    normalized === "both" ||
    normalized === "off"
  ) {
    return normalized;
  }
  throw new TelemetryConfigError(
    `Invalid RUN_TELEMETRY_SINK "${raw}". Expected one of: console, jsonl, both, off.`,
  );
}

/**
 * Reads telemetry settings from env at the composition root. Invalid values
 * fail at startup with a clear error; unset values keep the v1 defaults
 * (console sink, preview content mode, 400-character previews).
 */
export function readTelemetryConfig(
  env: Record<string, string | undefined> = process.env,
): TelemetryConfig {
  const rawSink = readTrimmed(env, "RUN_TELEMETRY_SINK");
  const jsonlPath = readTrimmed(env, "RUN_TELEMETRY_JSONL_PATH");
  const sink = parseSinkMode(rawSink, jsonlPath);

  if ((sink === "jsonl" || sink === "both") && !jsonlPath) {
    throw new TelemetryConfigError(
      `RUN_TELEMETRY_JSONL_PATH is required when RUN_TELEMETRY_SINK=${sink}.`,
    );
  }

  const rawContentMode = readTrimmed(env, "RUN_TELEMETRY_CONTENT_MODE");
  const contentMode = rawContentMode
    ? TelemetryContentModeSchema.safeParse(rawContentMode.toLowerCase())
    : { success: true as const, data: "preview" as const };
  if (!contentMode.success) {
    throw new TelemetryConfigError(
      `Invalid RUN_TELEMETRY_CONTENT_MODE "${rawContentMode}". Expected one of: metadata, preview, full.`,
    );
  }

  const rawPreviewLimit = readTrimmed(env, "RUN_TELEMETRY_PREVIEW_LIMIT");
  let previewLimit = DEFAULT_TELEMETRY_PREVIEW_LIMIT;
  if (rawPreviewLimit !== undefined) {
    if (!/^\d+$/.test(rawPreviewLimit)) {
      throw new TelemetryConfigError(
        `Invalid RUN_TELEMETRY_PREVIEW_LIMIT "${rawPreviewLimit}". Expected a positive integer.`,
      );
    }
    previewLimit = Number(rawPreviewLimit);
    if (!Number.isSafeInteger(previewLimit) || previewLimit <= 0) {
      throw new TelemetryConfigError(
        `Invalid RUN_TELEMETRY_PREVIEW_LIMIT "${rawPreviewLimit}". Expected a positive integer.`,
      );
    }
  }

  return {
    sink,
    ...(jsonlPath !== undefined ? { jsonlPath } : {}),
    contentMode: contentMode.data,
    previewLimit,
  };
}

export function createRunLogSinks(
  config: TelemetryConfig,
): RunLogSink[] {
  switch (config.sink) {
    case "off":
      return [];
    case "console":
      return [new ConsoleRunLogSink()];
    case "jsonl":
      return config.jsonlPath ? [new JsonlFileRunLogSink(config.jsonlPath)] : [];
    case "both":
      return [
        new ConsoleRunLogSink(),
        ...(config.jsonlPath ? [new JsonlFileRunLogSink(config.jsonlPath)] : []),
      ];
  }
}
