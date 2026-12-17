import { AIMessage } from "@langchain/core/messages";
import { createMiddleware } from "langchain";
import { getCurrentTaskInput, isGraphInterrupt } from "@langchain/langgraph";

import {
  allocateNewQuestionSegment,
  allocateResumeSegment,
  finishSegmentState,
} from "../telemetry/contract.js";
import {
  TelemetryCollector,
  defaultTelemetryRegistry,
  type TelemetryCollectorOptions,
  type TelemetryRegistry,
} from "../telemetry/collector.js";
import {
  buildRunInput,
  extractInterruptActionRequests,
  extractResumeDecision,
  extractTextContent,
  parseFetchResultMetadata,
  readResumeValuesFromRuntime,
  readThreadIdFromRuntime,
  tokenUsageFromMetadata,
  type TelemetryContentSettings,
} from "../telemetry/content.js";
import {
  classifyTelemetryError,
  finishReasonFromMetadata,
} from "../telemetry/errors.js";
import {
  DEFAULT_TELEMETRY_PREVIEW_LIMIT,
  PersistedTelemetryStateSchema,
  TelemetryContentModeSchema,
  TelemetryModelsSchema,
  type PersistedTelemetryState,
  type RunSegmentRecord,
  type TelemetryContentMode,
  type TelemetryModels,
} from "../telemetry/schema.js";
import { TelemetryState } from "../telemetry/state.js";

export interface TelemetryMiddlewareOptions {
  contentMode?: TelemetryContentMode;
  previewLimit?: number;
  registry?: TelemetryRegistry;
  emit?: (record: RunSegmentRecord) => void | Promise<void>;
  now?: () => number;
  generateId?: () => string;
  graphId?: string;
  assistantId?: string;
}

function logTelemetryError(context: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : "unknown error";
  console.error(`[telemetry] ${context} failed: ${detail}`);
}

function safeCurrentTaskInput(): Record<string, unknown> | undefined {
  try {
    const input = getCurrentTaskInput();
    return input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function readTelemetryStateFrom(
  ...sources: unknown[]
): PersistedTelemetryState | undefined {
  for (const source of sources) {
    const record = asRecord(source);
    if (!record || !("telemetryState" in record)) {
      continue;
    }
    const parsed = PersistedTelemetryStateSchema.safeParse(
      record.telemetryState,
    );
    if (parsed.success) {
      return parsed.data;
    }
  }
  return undefined;
}

function readProfileForNewQuestion(
  raw: Record<string, unknown> | undefined,
  state: unknown,
  previous: PersistedTelemetryState | undefined,
): { profileId: string; models: TelemetryModels } | undefined {
  const stateRecord = asRecord(state);
  const profileCandidate =
    raw?.profileId ?? stateRecord?.profileId ?? previous?.profileId;
  const modelsCandidate =
    raw?.resolvedModels ?? stateRecord?.resolvedModels ?? previous?.models;
  if (typeof profileCandidate !== "string" || !profileCandidate.trim()) {
    return undefined;
  }
  const models = TelemetryModelsSchema.safeParse(modelsCandidate);
  if (!models.success) {
    return undefined;
  }
  return { profileId: profileCandidate.trim(), models: models.data };
}

function readSystemPrompt(request: unknown): string {
  const record = asRecord(request);
  if (!record) {
    return "";
  }
  const systemMessage = asRecord(record.systemMessage);
  if (systemMessage) {
    if (typeof systemMessage.text === "string") {
      return systemMessage.text;
    }
    if ("content" in systemMessage) {
      return extractTextContent(systemMessage.content);
    }
  }
  return typeof record.systemPrompt === "string" ? record.systemPrompt : "";
}

function isStreamingRequest(request: unknown): boolean {
  const model = asRecord(asRecord(request)?.model);
  return typeof model?.streaming === "boolean" ? model.streaming : false;
}

function extractToolResultText(result: unknown): string {
  if (typeof result === "string") {
    return result;
  }
  const record = asRecord(result);
  if (!record) {
    return "";
  }
  if ("content" in record) {
    return extractTextContent(record.content);
  }
  if (typeof record.update === "string") {
    return record.update;
  }
  try {
    return JSON.stringify(record);
  } catch {
    return "";
  }
}

function classifyToolResult(
  resultText: string,
  result: unknown,
): {
  status: "success" | "error" | "timeout";
  errorCode?: string;
  errorMessage?: string;
} {
  const resultRecord = asRecord(result);
  const toolMessageStatus =
    typeof resultRecord?.status === "string" ? resultRecord.status : undefined;

  let parsed: Record<string, unknown> | undefined;
  if (resultText.trim().startsWith("{")) {
    try {
      parsed = asRecord(JSON.parse(resultText));
    } catch {
      parsed = undefined;
    }
  }

  if (parsed && parsed.ok === false) {
    const error = asRecord(parsed.error);
    const code = typeof error?.code === "string" ? error.code : undefined;
    const message =
      typeof error?.message === "string" ? error.message : "Tool failed";
    const status =
      code === "TIMEOUT" || /\btimed out\b/i.test(message)
        ? "timeout"
        : "error";
    return {
      status,
      ...(code !== undefined ? { errorCode: code } : {}),
      errorMessage: message,
    };
  }

  if (toolMessageStatus === "error") {
    return {
      status: "error",
      errorMessage: resultText || "Tool failed",
    };
  }

  return { status: "success" };
}

function readAborted(runtime: unknown): boolean {
  const signal = asRecord(runtime)?.signal as AbortSignal | undefined;
  return Boolean(signal?.aborted);
}

export function createTelemetryMiddleware(
  options: TelemetryMiddlewareOptions = {},
) {
  const contentMode = TelemetryContentModeSchema.parse(
    options.contentMode ?? "preview",
  );
  const previewLimit = options.previewLimit ?? DEFAULT_TELEMETRY_PREVIEW_LIMIT;
  if (!Number.isInteger(previewLimit) || previewLimit <= 0) {
    throw new Error("Telemetry previewLimit must be a positive integer.");
  }
  const contentSettings: TelemetryContentSettings = {
    contentMode,
    previewLimit,
  };
  const registry = options.registry ?? defaultTelemetryRegistry;
  const now = options.now ?? Date.now;
  const collectorOptions: TelemetryCollectorOptions = {
    contentMode,
    previewLimit,
    graphId: options.graphId ?? "agent",
    assistantId: options.assistantId ?? "agent",
    now,
    ...(options.emit ? { emit: options.emit } : {}),
  };

  function createCollector(
    threadId: string,
    state: PersistedTelemetryState,
    segment: TelemetryCollector["segment"],
    startedAtMs: number,
    input?: ReturnType<typeof buildRunInput>,
  ): TelemetryCollector {
    return new TelemetryCollector({
      threadId,
      state,
      segment,
      startedAtMs,
      ...(input !== undefined ? { input } : {}),
      options: collectorOptions,
    });
  }

  function ensureActiveCollector(
    threadId: string,
    runtime: unknown,
    ...stateSources: unknown[]
  ): TelemetryCollector | undefined {
    const active = registry.getCollector(threadId);
    if (active) {
      return active;
    }
    try {
      const persisted = readTelemetryStateFrom(...stateSources);
      if (!persisted) {
        return undefined;
      }
      const slot = registry.getSlot(threadId);
      const sameRun = slot?.runId === persisted.runId;
      const baseState = PersistedTelemetryStateSchema.parse({
        ...persisted,
        ...(sameRun && slot
          ? {
              nextSegmentIndex: Math.max(
                persisted.nextSegmentIndex,
                slot.nextSegmentIndex,
              ),
              usage: slot.accumulatedUsage,
              tools: slot.accumulatedTools,
            }
          : {}),
      });
      const startedAtMs = Math.round(now());
      const startedAt = new Date(startedAtMs).toISOString();
      const generatedSegmentId = options.generateId?.();
      const allocation = allocateResumeSegment(baseState, {
        startedAt,
        ...(generatedSegmentId ? { segmentId: generatedSegmentId } : {}),
      });
      const collector = createCollector(
        threadId,
        allocation.state,
        allocation.segment,
        startedAtMs,
      );
      registry.register(threadId, collector);

      const extracted = extractResumeDecision(
        readResumeValuesFromRuntime(runtime),
      );
      const waitedMs =
        sameRun && slot?.pausedAtMs !== undefined
          ? Math.max(0, startedAtMs - slot.pausedAtMs)
          : undefined;
      collector.recordHitlResume({
        decisionTypes: extracted.decisionTypes,
        ...(extracted.resumeValue !== undefined
          ? { resumeValue: extracted.resumeValue }
          : {}),
        ...(extracted.editedAction !== undefined
          ? { editedAction: extracted.editedAction }
          : {}),
        ...(extracted.resumeMessage !== undefined
          ? { resumeMessage: extracted.resumeMessage }
          : {}),
        ...(waitedMs !== undefined ? { waitedMs } : {}),
        atMs: startedAtMs,
        durationMs: 0,
      });
      return collector;
    } catch (error) {
      logTelemetryError("resume segment", error);
      return undefined;
    }
  }

  return createMiddleware({
    name: "runTelemetry",
    stateSchema: TelemetryState,
    beforeAgent: async (state, runtime) => {
      try {
        const raw = safeCurrentTaskInput();
        const previous = readTelemetryStateFrom(state, raw);
        const profile = readProfileForNewQuestion(raw, state, previous);
        const threadId = readThreadIdFromRuntime(runtime);
        if (!profile || !threadId) {
          return undefined;
        }
        const stateRecord = asRecord(state);
        const messages = stateRecord?.messages ?? raw?.messages;
        const input = buildRunInput(messages, contentSettings);
        const startedAtMs = Math.round(now());
        const startedAt = new Date(startedAtMs).toISOString();
        const runId = options.generateId?.();
        const segmentId = options.generateId?.();
        const allocation = allocateNewQuestionSegment(previous, {
          profileId: profile.profileId,
          models: profile.models,
          startedAt,
          ...(runId ? { runId } : {}),
          ...(segmentId ? { segmentId } : {}),
        });
        const collector = createCollector(
          threadId,
          allocation.state,
          allocation.segment,
          startedAtMs,
          input,
        );
        registry.register(threadId, collector);
        return { telemetryState: allocation.state };
      } catch (error) {
        logTelemetryError("beforeAgent", error);
        return undefined;
      }
    },
    wrapModelCall: async (request, handler) => {
      const req = asRecord(request) ?? {};
      const runtime = req.runtime;
      const threadId = readThreadIdFromRuntime(runtime);
      const collector = threadId
        ? ensureActiveCollector(
            threadId,
            runtime,
            req.state,
            safeCurrentTaskInput(),
          )
        : undefined;

      if (!collector || !threadId) {
        return handler(request);
      }

      const messages = Array.isArray(req.messages) ? req.messages : [];
      const systemPrompt = readSystemPrompt(request);
      const streaming = isStreamingRequest(request);
      const role = "agent" as const;
      const startedAtMs = collector.currentTimeMs();

      let response: Awaited<ReturnType<typeof handler>>;
      try {
        response = await handler(request);
      } catch (error) {
        try {
          const endedAtMs = collector.currentTimeMs();
          const classified = classifyTelemetryError(error, {
            signalAborted: readAborted(runtime),
          });
          collector.recordAgentStep({
            name: "model_request",
            kind: "step",
            startedAtMs,
            endedAtMs,
            status: classified.status,
          });
          collector.recordLlmCall({
            role,
            provider: collector.models.agent.provider,
            model: collector.models.agent.model,
            startedAtMs,
            endedAtMs,
            status: classified.status,
            streaming,
            messages,
            systemPrompt,
            errorCode: classified.code,
            errorMessage: classified.message,
          });
          if (classified.status === "cancelled") {
            collector.recordCancellation({
              reason: "model_call_cancelled",
              message: classified.message,
              atMs: startedAtMs,
              durationMs: endedAtMs - startedAtMs,
            });
          } else {
            collector.recordError({
              source: "model",
              name: classified.name,
              code: classified.code,
              message: classified.message,
              status: classified.status,
              atMs: startedAtMs,
              durationMs: endedAtMs - startedAtMs,
            });
          }
          collector.finalize(
            classified.status === "cancelled" ? "cancelled" : "error",
            endedAtMs,
          );
          registry.clear(threadId);
        } catch (telemetryError) {
          logTelemetryError("model error", telemetryError);
          try {
            collector.finalize("error", collector.currentTimeMs());
          } catch {
            // Telemetry must never mask the original model error.
          }
          registry.clear(threadId);
        }
        throw error;
      }

      try {
        const endedAtMs = collector.currentTimeMs();
        const aiMessage = AIMessage.isInstance(response) ? response : undefined;
        const responseText = aiMessage
          ? extractTextContent(aiMessage.content)
          : undefined;
        const usage = aiMessage
          ? tokenUsageFromMetadata(aiMessage.usage_metadata)
          : undefined;
        const finishReason = aiMessage
          ? finishReasonFromMetadata(aiMessage.response_metadata)
          : undefined;
        const toolCallNames = aiMessage?.tool_calls
          ?.map((call) => call.name)
          .filter((name): name is string => typeof name === "string");
        collector.recordAgentStep({
          name: "model_request",
          kind: "step",
          startedAtMs,
          endedAtMs,
          status: "success",
        });
        collector.recordLlmCall({
          role,
          provider: collector.models.agent.provider,
          model: collector.models.agent.model,
          startedAtMs,
          endedAtMs,
          status: "success",
          streaming,
          messages,
          systemPrompt,
          ...(responseText !== undefined ? { responseText } : {}),
          ...(toolCallNames && toolCallNames.length > 0
            ? { toolCallNames }
            : {}),
          ...(usage !== undefined ? { usage } : {}),
          ...(finishReason !== undefined ? { finishReason } : {}),
        });
      } catch (telemetryError) {
        logTelemetryError("model success", telemetryError);
      }

      return response;
    },
    wrapToolCall: async (request, handler) => {
      const req = asRecord(request) ?? {};
      const runtime = req.runtime;
      const threadId = readThreadIdFromRuntime(runtime);
      const collector = threadId
        ? ensureActiveCollector(
            threadId,
            runtime,
            req.state,
            safeCurrentTaskInput(),
          )
        : undefined;

      if (!collector || !threadId) {
        return handler(request);
      }

      const toolName = request.toolCall.name;
      const callId =
        typeof request.toolCall.id === "string" && request.toolCall.id
          ? request.toolCall.id
          : undefined;
      const args = request.toolCall.args;
      const startedAtMs = collector.currentTimeMs();

      let result: Awaited<ReturnType<typeof handler>>;
      try {
        result = await handler(request);
      } catch (error) {
        try {
          const endedAtMs = collector.currentTimeMs();
          if (isGraphInterrupt(error)) {
            const interrupts = (error as { interrupts?: unknown }).interrupts;
            const extracted = extractInterruptActionRequests(interrupts, {
              toolName,
              args,
            });
            collector.recordToolCall({
              toolName,
              callId,
              startedAtMs,
              endedAtMs,
              status: "interrupted",
              args,
              resultText: "",
            });
            collector.recordHitlInterrupt({
              interruptId: extracted.interruptId,
              toolName,
              callId,
              actionRequests: extracted.actionRequests,
              atMs: endedAtMs,
            });
            const record = collector.finalize("interrupted", endedAtMs);
            registry.pause(threadId, {
              runId: collector.segment.runId,
              nextSegmentIndex: collector.segment.segmentIndex + 1,
              pausedAtMs: endedAtMs,
              accumulatedUsage:
                record?.usage.accumulated ?? collector.getAccumulatedUsage(),
              accumulatedTools:
                record?.tools.accumulated ?? collector.getAccumulatedTools(),
            });
          } else {
            const classified = classifyTelemetryError(error, {
              signalAborted: readAborted(runtime),
            });
            collector.recordToolCall({
              toolName,
              callId,
              startedAtMs,
              endedAtMs,
              status: classified.status,
              args,
              resultText: "",
              ...(classified.code !== undefined
                ? { errorCode: classified.code }
                : {}),
              errorMessage: classified.message,
            });
            if (classified.status === "cancelled") {
              collector.recordCancellation({
                reason: "tool_call_cancelled",
                message: classified.message,
                atMs: startedAtMs,
                durationMs: endedAtMs - startedAtMs,
              });
            } else {
              collector.recordError({
                source: "tool",
                name: classified.name ?? toolName,
                code: classified.code,
                message: classified.message,
                status: classified.status,
                atMs: startedAtMs,
                durationMs: endedAtMs - startedAtMs,
              });
            }
            collector.finalize(
              classified.status === "cancelled" ? "cancelled" : "error",
              endedAtMs,
            );
            registry.clear(threadId);
          }
        } catch (telemetryError) {
          logTelemetryError("tool error", telemetryError);
          if (isGraphInterrupt(error)) {
            registry.pause(threadId, {
              runId: collector.segment.runId,
              nextSegmentIndex: collector.segment.segmentIndex + 1,
              pausedAtMs: collector.currentTimeMs(),
              accumulatedUsage: collector.getAccumulatedUsage(),
              accumulatedTools: collector.getAccumulatedTools(),
            });
          } else {
            registry.clear(threadId);
          }
        }
        throw error;
      }

      try {
        const endedAtMs = collector.currentTimeMs();
        const resultText = extractToolResultText(result);
        const outcome = classifyToolResult(resultText, result);
        const resultMetadata = parseFetchResultMetadata(toolName, resultText);
        collector.recordToolCall({
          toolName,
          callId,
          startedAtMs,
          endedAtMs,
          status: outcome.status,
          args,
          resultText,
          ...(resultMetadata !== undefined ? { resultMetadata } : {}),
          ...(outcome.errorCode !== undefined
            ? { errorCode: outcome.errorCode }
            : {}),
          ...(outcome.errorMessage !== undefined
            ? { errorMessage: outcome.errorMessage }
            : {}),
        });
        if (outcome.status !== "success") {
          collector.recordError({
            source: "tool",
            name: toolName,
            code: outcome.errorCode,
            message: outcome.errorMessage ?? (resultText || "Tool failed"),
            status: outcome.status,
            atMs: startedAtMs,
            durationMs: endedAtMs - startedAtMs,
          });
        }
      } catch (telemetryError) {
        logTelemetryError("tool success", telemetryError);
      }

      return result;
    },
    afterAgent: async (_state, runtime) => {
      try {
        const threadId = readThreadIdFromRuntime(runtime);
        if (!threadId) {
          return undefined;
        }
        const collector = registry.getCollector(threadId);
        if (!collector) {
          return undefined;
        }
        const endedAtMs = collector.currentTimeMs();
        const record = collector.finalize("success", endedAtMs);
        registry.clear(threadId);
        if (!record) {
          return undefined;
        }
        const telemetryState = finishSegmentState(
          collector.stateAtSegmentStart,
          {
            segmentId: collector.segment.segmentId,
            status: "success",
            endedAt: record.endedAt,
            usage: record.usage,
            tools: record.tools,
          },
        );
        return { telemetryState };
      } catch (error) {
        logTelemetryError("afterAgent", error);
        try {
          const threadId = readThreadIdFromRuntime(runtime);
          if (threadId) {
            registry.clear(threadId);
          }
        } catch {
          // Ignore cleanup failures; telemetry is best-effort.
        }
        return undefined;
      }
    },
  });
}
