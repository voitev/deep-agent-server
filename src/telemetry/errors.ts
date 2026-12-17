import type { TelemetryEventStatus } from "./schema.js";

export interface ClassifiedError {
  status: Extract<TelemetryEventStatus, "error" | "timeout" | "cancelled">;
  name?: string;
  code?: string;
  message: string;
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

export function classifyTelemetryError(
  error: unknown,
  options: { signalAborted?: boolean } = {},
): ClassifiedError {
  const errorRecord = error && typeof error === "object" ? (error as { name?: unknown; message?: unknown }) : undefined;
  const name = typeof errorRecord?.name === "string" ? errorRecord.name : undefined;
  const message =
    typeof errorRecord?.message === "string" && errorRecord.message.length > 0
      ? errorRecord.message
      : typeof error === "string" && error.length > 0
        ? error
        : "Unknown error";
  const code = errorCode(error);

  const isAbort =
    options.signalAborted === true ||
    name === "AbortError" ||
    code === "ABORT_ERR" ||
    code === "ABORTED";
  if (isAbort) {
    return {
      status: "cancelled",
      ...(name !== undefined ? { name } : {}),
      code: code ?? "ABORTED",
      message,
    };
  }

  const isTimeout =
    name === "TimeoutError" ||
    code === "TIMEOUT" ||
    code === "ETIMEDOUT" ||
    /\btimed out\b/i.test(message);
  if (isTimeout) {
    return {
      status: "timeout",
      ...(name !== undefined ? { name } : {}),
      code: code ?? "TIMEOUT",
      message,
    };
  }

  return {
    status: "error",
    ...(name !== undefined ? { name } : {}),
    ...(code !== undefined ? { code } : {}),
    message,
  };
}

export function finishReasonFromMetadata(
  metadata: unknown,
): string | undefined {
  if (!metadata || typeof metadata !== "object") {
    return undefined;
  }
  const record = metadata as Record<string, unknown>;
  if (typeof record.finish_reason === "string" && record.finish_reason) {
    return record.finish_reason;
  }
  if (typeof record.stop_reason === "string" && record.stop_reason) {
    return record.stop_reason;
  }
  return undefined;
}
