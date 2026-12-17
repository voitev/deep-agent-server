import {
  buildMessagePreviews,
  countMessagesChars,
  previewText,
  sanitizeJsonForContent,
  stringifyArgsForContent,
  systemPromptForContent,
  type TelemetryContentSettings,
} from "./content.js";
import type { SegmentIdentity } from "./contract.js";
import {
  redactSecrets,
  redactValueDeep,
} from "./redaction.js";
import {
  RunSegmentRecordSchema,
  type AgentStepKind,
  type ErrorSource,
  type HitlDecisionType,
  type PersistedTelemetryState,
  type RunEvent,
  type RunInput,
  type RunSegmentRecord,
  type RunStatus,
  type TelemetryContentMode,
  type TelemetryEventStatus,
  type TelemetryModels,
  type TokenUsage,
  type ToolCounters,
  type ToolResultMetadata,
  type UsageCounters,
} from "./schema.js";

export interface TelemetryCollectorOptions extends TelemetryContentSettings {
  graphId?: string;
  assistantId?: string;
  now?: () => number;
  emit?: (record: RunSegmentRecord) => void | Promise<void>;
}

export interface TelemetryCollectorInit {
  threadId: string;
  state: PersistedTelemetryState;
  segment: SegmentIdentity;
  input?: RunInput;
  startedAtMs?: number;
  options: TelemetryCollectorOptions;
}

const TOKEN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;

function cloneUsage(usage: UsageCounters): UsageCounters {
  return { ...usage };
}

function cloneTools(tools: ToolCounters): ToolCounters {
  return {
    ...tools,
    byName: Object.fromEntries(
      Object.entries(tools.byName).map(([name, counters]) => [
        name,
        { ...counters },
      ]),
    ),
  };
}

function emptyUsage(): UsageCounters {
  return {
    llmCalls: 0,
    visionCalls: 0,
    transcriptionCalls: 0,
  };
}

function emptyTools(): ToolCounters {
  return {
    calls: 0,
    success: 0,
    error: 0,
    timeout: 0,
    cancelled: 0,
    byName: {},
  };
}

function logTelemetryError(context: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : "unknown error";
  console.error(`[telemetry] ${context} failed: ${detail}`);
}

export interface LlmCallInput {
  role: "agent" | "structured";
  provider?: string;
  model?: string;
  startedAtMs: number;
  endedAtMs: number;
  status: TelemetryEventStatus;
  finishReason?: string;
  streaming: boolean;
  messages: unknown[];
  systemPrompt?: string;
  responseText?: string;
  toolCallNames?: string[];
  usage?: TokenUsage;
  errorCode?: string;
  errorMessage?: string;
}

export interface ToolCallInput {
  toolName: string;
  callId?: string;
  startedAtMs: number;
  endedAtMs: number;
  status: TelemetryEventStatus;
  args?: unknown;
  resultText: string;
  resultMetadata?: ToolResultMetadata;
  errorCode?: string;
  errorMessage?: string;
}

export interface TranscriptionCallInput {
  provider?: string;
  model?: string;
  format?: string;
  language?: string;
  requestedLanguage?: string;
  audioDurationSeconds?: number;
  usage?: { seconds?: number; totalTokens?: number };
  text: string;
  startedAtMs: number;
  endedAtMs: number;
  status: TelemetryEventStatus;
  errorCode?: string;
  errorMessage?: string;
}

export interface VisionCallInput {
  provider?: string;
  model?: string;
  task: string;
  responseText?: string;
  usage?: TokenUsage;
  startedAtMs: number;
  endedAtMs: number;
  status: TelemetryEventStatus;
  errorCode?: string;
  errorMessage?: string;
}

export interface HitlInterruptInput {
  interruptId?: string;
  toolName?: string;
  callId?: string;
  actionRequests: Array<{ name: string; args?: unknown }>;
  atMs?: number;
  durationMs?: number;
}

export interface HitlResumeInput {
  decisionTypes: HitlDecisionType[];
  resumeValue?: unknown;
  editedAction?: unknown;
  resumeMessage?: string;
  waitedMs?: number;
  atMs?: number;
  durationMs?: number;
}

export interface ErrorInput {
  source: ErrorSource;
  name?: string;
  code?: string;
  message: string;
  status?: TelemetryEventStatus;
  atMs?: number;
  durationMs?: number;
}

export interface CancellationInput {
  reason: string;
  message?: string;
  atMs?: number;
  durationMs?: number;
}

export class TelemetryCollector {
  readonly threadId: string;
  readonly segment: SegmentIdentity;
  readonly graphId: string;
  readonly assistantId: string;
  readonly profileId: string;
  readonly models: TelemetryModels;
  readonly contentMode: TelemetryContentMode;
  readonly previewLimit: number;
  readonly stateAtSegmentStart: PersistedTelemetryState;
  readonly input?: RunInput;
  readonly startedAtMs: number;

  private readonly options: TelemetryCollectorOptions;
  private readonly events: RunEvent[] = [];
  private readonly usageSegment: UsageCounters = emptyUsage();
  private readonly usageAccumulated: UsageCounters;
  private readonly toolsSegment: ToolCounters = emptyTools();
  private readonly toolsAccumulated: ToolCounters;
  private stepCounter = 0;
  private redactions = 0;
  private finalized = false;

  constructor(init: TelemetryCollectorInit) {
    this.threadId = init.threadId;
    this.segment = init.segment;
    this.graphId = init.options.graphId ?? "agent";
    this.assistantId = init.options.assistantId ?? "agent";
    this.profileId = init.state.profileId;
    this.models = init.state.models;
    this.contentMode = init.options.contentMode;
    this.previewLimit = init.options.previewLimit;
    this.stateAtSegmentStart = init.state;
    this.input = init.input;
    this.options = init.options;
    this.startedAtMs =
      init.startedAtMs ?? Math.round((init.options.now ?? Date.now)());
    this.usageAccumulated = cloneUsage(init.state.usage);
    this.toolsAccumulated = cloneTools(init.state.tools);
  }

  private sanitizeText(value: string): string {
    const result = redactSecrets(value);
    this.redactions += result.count;
    return result.value;
  }

  private get settings(): TelemetryContentSettings {
    return {
      contentMode: this.contentMode,
      previewLimit: this.previewLimit,
      sanitizeText: (value) => this.sanitizeText(value),
      onRedaction: (count) => {
        this.redactions += count;
      },
    };
  }

  private nowMs(): number {
    return Math.round((this.options.now ?? Date.now)());
  }

  currentTimeMs(): number {
    return this.nowMs();
  }

  private base(startMs: number, endMs: number, status: TelemetryEventStatus) {
    const safeEnd = Math.max(startMs, endMs);
    return {
      at: new Date(startMs).toISOString(),
      durationMs: Math.max(0, Math.round(safeEnd - startMs)),
      status,
    };
  }

  private addTokenUsage(usage: TokenUsage | undefined): void {
    if (!usage) {
      return;
    }
    for (const field of TOKEN_FIELDS) {
      const value = usage[field];
      if (value === undefined) {
        continue;
      }
      this.usageSegment[field] = (this.usageSegment[field] ?? 0) + value;
      this.usageAccumulated[field] =
        (this.usageAccumulated[field] ?? 0) + value;
    }
  }

  private incrementUsageCounter(
    field: "llmCalls" | "visionCalls" | "transcriptionCalls",
  ): void {
    this.usageSegment[field] += 1;
    this.usageAccumulated[field] += 1;
  }

  private incrementTranscriptionUsage(
    usage: { seconds?: number; totalTokens?: number } | undefined,
  ): void {
    if (!usage) {
      return;
    }
    if (usage.seconds !== undefined) {
      this.usageSegment.transcriptionSeconds =
        (this.usageSegment.transcriptionSeconds ?? 0) + usage.seconds;
      this.usageAccumulated.transcriptionSeconds =
        (this.usageAccumulated.transcriptionSeconds ?? 0) + usage.seconds;
    }
    if (usage.totalTokens !== undefined) {
      this.usageSegment.transcriptionTokens =
        (this.usageSegment.transcriptionTokens ?? 0) + usage.totalTokens;
      this.usageAccumulated.transcriptionTokens =
        (this.usageAccumulated.transcriptionTokens ?? 0) + usage.totalTokens;
    }
  }

  private incrementToolCounters(
    toolName: string,
    status: TelemetryEventStatus,
  ): void {
    const apply = (counters: ToolCounters) => {
      counters.calls += 1;
      const byName = (counters.byName[toolName] ??= {
        calls: 0,
        success: 0,
        error: 0,
        timeout: 0,
        cancelled: 0,
      });
      byName.calls += 1;
      if (status === "success") {
        counters.success += 1;
        byName.success += 1;
      } else if (status === "error") {
        counters.error += 1;
        byName.error += 1;
      } else if (status === "timeout") {
        counters.timeout += 1;
        byName.timeout += 1;
      } else if (status === "cancelled") {
        counters.cancelled += 1;
        byName.cancelled += 1;
      }
    };
    apply(this.toolsSegment);
    apply(this.toolsAccumulated);
  }

  getAccumulatedUsage(): UsageCounters {
    return cloneUsage(this.usageAccumulated);
  }

  getAccumulatedTools(): ToolCounters {
    return cloneTools(this.toolsAccumulated);
  }

  recordAgentStep(input: {
    name: string;
    kind: AgentStepKind;
    parentStep?: number;
    startedAtMs: number;
    endedAtMs: number;
    status: TelemetryEventStatus;
  }): void {
    const step = ++this.stepCounter;
    this.events.push({
      type: "agent_step",
      ...this.base(input.startedAtMs, input.endedAtMs, input.status),
      step,
      name: input.name,
      kind: input.kind,
      ...(input.parentStep !== undefined ? { parentStep: input.parentStep } : {}),
    });
  }

  recordLlmCall(input: LlmCallInput): void {
    const response = previewText(input.responseText, this.settings);
    const errorMessage = previewText(input.errorMessage, this.settings);
    const systemPrompt = systemPromptForContent(
      input.systemPrompt,
      this.settings,
    );
    const messages = buildMessagePreviews(input.messages, this.settings);
    this.events.push({
      type: "llm_call",
      ...this.base(input.startedAtMs, input.endedAtMs, input.status),
      role: input.role,
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.finishReason !== undefined
        ? { finishReason: input.finishReason }
        : {}),
      streaming: input.streaming,
      requestMessageCount: input.messages.length,
      requestChars: countMessagesChars(input.messages),
      responseChars: input.responseText?.length ?? 0,
      systemPromptLength: input.systemPrompt?.length ?? 0,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(messages !== undefined ? { messages } : {}),
      ...(response !== undefined ? { response } : {}),
      ...(input.toolCallNames !== undefined
        ? { toolCallNames: input.toolCallNames }
        : {}),
      ...(input.usage !== undefined ? { usage: input.usage } : {}),
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    });
    this.incrementUsageCounter("llmCalls");
    this.addTokenUsage(input.usage);
  }

  recordToolCall(input: ToolCallInput): void {
    const argKeys =
      input.args && typeof input.args === "object" && !Array.isArray(input.args)
        ? Object.keys(input.args as Record<string, unknown>)
        : undefined;
    const args = stringifyArgsForContent(input.args, this.settings);
    const result = previewText(input.resultText, this.settings);
    const errorMessage = previewText(input.errorMessage, this.settings);
    this.events.push({
      type: "tool_call",
      ...this.base(input.startedAtMs, input.endedAtMs, input.status),
      toolName: input.toolName,
      ...(input.callId !== undefined ? { callId: input.callId } : {}),
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(argKeys !== undefined ? { argKeys } : {}),
      ...(args !== undefined ? { args } : {}),
      resultChars: input.resultText.length,
      ...(result !== undefined ? { result } : {}),
      ...(input.resultMetadata !== undefined
        ? { resultMetadata: input.resultMetadata }
        : {}),
    });
    this.incrementToolCounters(input.toolName, input.status);
  }

  recordTranscriptionCall(input: TranscriptionCallInput): void {
    const text = previewText(input.text, this.settings);
    const errorMessage = previewText(input.errorMessage, this.settings);
    const usage =
      input.usage &&
      (input.usage.seconds !== undefined ||
        input.usage.totalTokens !== undefined)
        ? {
            ...(input.usage.seconds !== undefined
              ? { seconds: input.usage.seconds }
              : {}),
            ...(input.usage.totalTokens !== undefined
              ? { totalTokens: input.usage.totalTokens }
              : {}),
          }
        : undefined;
    this.events.push({
      type: "transcription_call",
      ...this.base(input.startedAtMs, input.endedAtMs, input.status),
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.format !== undefined ? { format: input.format } : {}),
      ...(input.language !== undefined ? { language: input.language } : {}),
      ...(input.requestedLanguage !== undefined
        ? { requestedLanguage: input.requestedLanguage }
        : {}),
      ...(input.audioDurationSeconds !== undefined
        ? { audioDurationSeconds: input.audioDurationSeconds }
        : {}),
      ...(usage !== undefined ? { usage } : {}),
      textChars: input.text.length,
      ...(text !== undefined ? { text } : {}),
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    });
    this.incrementUsageCounter("transcriptionCalls");
    this.incrementTranscriptionUsage(input.usage);
  }

  recordVisionCall(input: VisionCallInput): void {
    const task = previewText(input.task, this.settings);
    const response = previewText(input.responseText, this.settings);
    const errorMessage = previewText(input.errorMessage, this.settings);
    this.events.push({
      type: "vision_call",
      ...this.base(input.startedAtMs, input.endedAtMs, input.status),
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      taskChars: input.task.length,
      ...(task !== undefined ? { task } : {}),
      responseChars: input.responseText?.length ?? 0,
      ...(response !== undefined ? { response } : {}),
      ...(input.usage !== undefined ? { usage: input.usage } : {}),
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    });
    this.incrementUsageCounter("visionCalls");
    this.addTokenUsage(input.usage);
  }

  recordHitlInterrupt(input: HitlInterruptInput): void {
    const atMs = input.atMs ?? this.nowMs();
    const durationMs = input.durationMs ?? 0;
    const invalidMetadata = this.contentMode === "metadata";
    const actionRequests = invalidMetadata
      ? undefined
      : input.actionRequests.flatMap((request) => {
          const args = sanitizeJsonForContent(request.args, this.settings);
          return [
            {
              name: request.name,
              ...(args !== undefined ? { args } : {}),
            },
          ];
        });
    this.events.push({
      type: "hitl_interrupt",
      ...this.base(atMs, atMs + durationMs, "interrupted"),
      ...(input.interruptId !== undefined
        ? { interruptId: input.interruptId }
        : {}),
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      ...(input.callId !== undefined ? { callId: input.callId } : {}),
      actionRequestNames: input.actionRequests.map((request) => request.name),
      ...(actionRequests !== undefined && actionRequests.length > 0
        ? { actionRequests }
        : {}),
    });
  }

  recordHitlResume(input: HitlResumeInput): void {
    const atMs = input.atMs ?? this.nowMs();
    const durationMs = input.durationMs ?? 0;
    const resume = sanitizeJsonForContent(input.resumeValue, this.settings);
    const editedAction = sanitizeJsonForContent(
      input.editedAction,
      this.settings,
    );
    const resumeMessage = previewText(input.resumeMessage, this.settings);
    this.events.push({
      type: "hitl_resume",
      ...this.base(atMs, atMs + durationMs, "success"),
      decisionTypes: input.decisionTypes,
      ...(resume !== undefined ? { resume } : {}),
      ...(editedAction !== undefined ? { editedAction } : {}),
      ...(resumeMessage !== undefined ? { resumeMessage } : {}),
      ...(input.waitedMs !== undefined ? { waitedMs: input.waitedMs } : {}),
    });
  }

  recordError(input: ErrorInput): void {
    const atMs = input.atMs ?? this.nowMs();
    const durationMs = input.durationMs ?? 0;
    const rawMessage = input.message || "Error";
    const message = previewText(rawMessage, this.settings);
    this.events.push({
      type: "error",
      ...this.base(
        atMs,
        atMs + durationMs,
        input.status ?? "error",
      ),
      source: input.source,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.code !== undefined ? { code: input.code } : {}),
      ...(message !== undefined ? { message } : {}),
    });
  }

  recordCancellation(input: CancellationInput): void {
    const atMs = input.atMs ?? this.nowMs();
    const durationMs = input.durationMs ?? 0;
    const message = previewText(input.message, this.settings);
    this.events.push({
      type: "cancellation",
      ...this.base(atMs, atMs + durationMs, "cancelled"),
      reason: input.reason,
      ...(message !== undefined ? { message } : {}),
    });
  }

  finalize(status: RunStatus, endedAtMs?: number): RunSegmentRecord | undefined {
    if (this.finalized) {
      return undefined;
    }
    this.finalized = true;
    const endedMs = Math.max(
      this.startedAtMs,
      Math.round(endedAtMs ?? this.nowMs()),
    );
    const input =
      this.segment.segmentIndex === 0
        ? (this.input ?? { role: "user" as const, chars: 0, attachments: [] })
        : undefined;

    const candidate: Record<string, unknown> = {
      schemaVersion: 1,
      runId: this.segment.runId,
      segmentId: this.segment.segmentId,
      segmentIndex: this.segment.segmentIndex,
      threadId: this.threadId,
      graphId: this.graphId,
      assistantId: this.assistantId,
      profileId: this.profileId,
      models: this.models,
      status,
      hitlPaused: status === "interrupted",
      startedAt: new Date(this.startedAtMs).toISOString(),
      endedAt: new Date(endedMs).toISOString(),
      durationMs: endedMs - this.startedAtMs,
      events: this.events,
      usage: {
        segment: cloneUsage(this.usageSegment),
        accumulated: cloneUsage(this.usageAccumulated),
      },
      tools: {
        segment: cloneTools(this.toolsSegment),
        accumulated: cloneTools(this.toolsAccumulated),
      },
      contentMode: this.contentMode,
      previewLimit: this.previewLimit,
      redactions: this.redactions,
      ...(input !== undefined ? { input } : {}),
    };

    // Final recursive sweep catches secret-looking strings in metadata fields
    // that are not part of preview/full content (for example resultMetadata or
    // model ids). Content fields were already redacted before truncation.
    const sweep = { count: 0 };
    const swept = redactValueDeep(candidate, sweep);
    if (sweep.count > 0) {
      this.redactions += sweep.count;
      swept.redactions = this.redactions;
    }

    const record = RunSegmentRecordSchema.parse(swept);

    if (this.options.emit) {
      try {
        const result = this.options.emit(record);
        if (result && typeof (result as Promise<void>).catch === "function") {
          void (result as Promise<void>).catch((error) => {
            logTelemetryError("emit", error);
          });
        }
      } catch (error) {
        logTelemetryError("emit", error);
      }
    }

    return record;
  }
}

export interface RunTelemetrySlot {
  readonly runId: string;
  readonly nextSegmentIndex: number;
  readonly collector?: TelemetryCollector;
  readonly pausedAtMs?: number;
  readonly accumulatedUsage: UsageCounters;
  readonly accumulatedTools: ToolCounters;
}

export class TelemetryRegistry {
  private readonly slots = new Map<string, RunTelemetrySlot>();

  getSlot(threadId: string): RunTelemetrySlot | undefined {
    return this.slots.get(threadId);
  }

  getCollector(threadId: string): TelemetryCollector | undefined {
    return this.slots.get(threadId)?.collector;
  }

  register(threadId: string, collector: TelemetryCollector): void {
    const existing = this.slots.get(threadId);
    const sameRun = existing?.runId === collector.segment.runId;
    this.slots.set(threadId, {
      runId: collector.segment.runId,
      nextSegmentIndex: sameRun
        ? Math.max(
            existing.nextSegmentIndex,
            collector.segment.segmentIndex + 1,
          )
        : collector.segment.segmentIndex + 1,
      collector,
      accumulatedUsage: collector.getAccumulatedUsage(),
      accumulatedTools: collector.getAccumulatedTools(),
    });
  }

  pause(
    threadId: string,
    input: {
      runId: string;
      nextSegmentIndex: number;
      pausedAtMs: number;
      accumulatedUsage: UsageCounters;
      accumulatedTools: ToolCounters;
    },
  ): void {
    this.slots.set(threadId, {
      runId: input.runId,
      nextSegmentIndex: input.nextSegmentIndex,
      pausedAtMs: input.pausedAtMs,
      accumulatedUsage: input.accumulatedUsage,
      accumulatedTools: input.accumulatedTools,
    });
  }

  clear(threadId: string): void {
    this.slots.delete(threadId);
  }
}

export const defaultTelemetryRegistry = new TelemetryRegistry();
