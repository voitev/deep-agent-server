import { randomUUID } from "node:crypto";

import {
  PersistedTelemetryStateSchema,
  RunRecordSchema,
  RunSegmentRecordSchema,
  RUN_TELEMETRY_SCHEMA_VERSION,
  TelemetryModelsSchema,
  type PersistedTelemetryState,
  type RunRecord,
  type RunSegmentRecord,
  type RunStatus,
  type TelemetryModels,
  type ToolCounters,
  type UsageCounters,
} from "./schema.js";

export class TelemetryContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelemetryContractError";
  }
}

export interface SegmentIdentity {
  runId: string;
  segmentId: string;
  segmentIndex: number;
}

export interface SegmentAllocation {
  state: PersistedTelemetryState;
  segment: SegmentIdentity;
}

export function createEmptyUsageCounters(
  overrides: Partial<UsageCounters> = {},
): UsageCounters {
  return {
    llmCalls: 0,
    visionCalls: 0,
    transcriptionCalls: 0,
    ...overrides,
  };
}

export function createEmptyToolCounters(
  overrides: Partial<ToolCounters> = {},
): ToolCounters {
  return {
    calls: 0,
    success: 0,
    error: 0,
    timeout: 0,
    cancelled: 0,
    byName: {},
    ...overrides,
  };
}

export interface AllocateNewQuestionOptions {
  profileId: string;
  models: TelemetryModels;
  startedAt: string;
  runId?: string;
  segmentId?: string;
}

/**
 * Starts a new logical run for a new user question in a thread.
 *
 * Each user question gets a fresh runId and segmentIndex 0; all usage/tool
 * counters and segment state from the previous logical run are reset. The
 * thread profileId must not change mid-thread.
 */
export function allocateNewQuestionSegment(
  previous: PersistedTelemetryState | undefined,
  options: AllocateNewQuestionOptions,
): SegmentAllocation {
  if (previous) {
    const parsedPrevious = PersistedTelemetryStateSchema.parse(previous);
    if (parsedPrevious.profileId !== options.profileId) {
      throw new TelemetryContractError(
        `Cannot start a new run with profile "${options.profileId}" in a thread bound to profile "${parsedPrevious.profileId}".`,
      );
    }
  }

  const runId = options.runId ?? randomUUID();
  const segmentId = options.segmentId ?? randomUUID();
  const models = TelemetryModelsSchema.parse(options.models);
  const state = PersistedTelemetryStateSchema.parse({
    schemaVersion: RUN_TELEMETRY_SCHEMA_VERSION,
    runId,
    profileId: options.profileId,
    models,
    nextSegmentIndex: 1,
    usage: createEmptyUsageCounters(),
    tools: createEmptyToolCounters(),
    currentSegmentId: segmentId,
    currentSegmentIndex: 0,
    lastSegmentStartedAt: options.startedAt,
  });

  return {
    state,
    segment: {
      runId,
      segmentId,
      segmentIndex: 0,
    },
  };
}

export interface AllocateResumeOptions {
  startedAt: string;
  segmentId?: string;
}

/**
 * Continues the existing logical run after a HITL interrupt. The resume
 * segment keeps the same runId, receives the next contiguous segmentIndex and
 * keeps accumulated usage/tool counters.
 */
export function allocateResumeSegment(
  state: PersistedTelemetryState,
  options: AllocateResumeOptions,
): SegmentAllocation {
  const parsed = PersistedTelemetryStateSchema.parse(state);

  if (
    parsed.lastSegmentStatus !== undefined &&
    parsed.lastSegmentStatus !== "interrupted"
  ) {
    throw new TelemetryContractError(
      `Cannot resume logical run "${parsed.runId}" after segment status "${parsed.lastSegmentStatus}".`,
    );
  }

  const segmentIndex = parsed.nextSegmentIndex;
  const segmentId = options.segmentId ?? randomUUID();
  const {
    lastSegmentEndedAt: _previousEndedAt,
    lastSegmentStatus: _previousStatus,
    ...activeState
  } = parsed;

  const nextState = PersistedTelemetryStateSchema.parse({
    ...activeState,
    nextSegmentIndex: segmentIndex + 1,
    currentSegmentId: segmentId,
    currentSegmentIndex: segmentIndex,
    lastSegmentStartedAt: options.startedAt,
  });

  return {
    state: nextState,
    segment: {
      runId: parsed.runId,
      segmentId,
      segmentIndex,
    },
  };
}

export interface FinishSegmentOptions {
  segmentId: string;
  status: RunStatus;
  endedAt: string;
  usage: {
    segment: UsageCounters;
    accumulated: UsageCounters;
  };
  tools: {
    segment: ToolCounters;
    accumulated: ToolCounters;
  };
}

/**
 * Persists the outcome of the active segment into the checkpoint telemetry
 * state. Only counters and correlation fields are stored; event content stays
 * in the sink.
 */
export function finishSegmentState(
  state: PersistedTelemetryState,
  options: FinishSegmentOptions,
): PersistedTelemetryState {
  const parsed = PersistedTelemetryStateSchema.parse(state);
  if (parsed.currentSegmentId !== options.segmentId) {
    throw new TelemetryContractError(
      `Cannot finish segment "${options.segmentId}"; active segment is "${parsed.currentSegmentId ?? "none"}".`,
    );
  }

  return PersistedTelemetryStateSchema.parse({
    ...parsed,
    lastSegmentEndedAt: options.endedAt,
    lastSegmentStatus: options.status,
    usage: options.usage.accumulated,
    tools: options.tools.accumulated,
  });
}

function validateSegmentSequence(segments: RunSegmentRecord[]): void {
  if (segments.length === 0) {
    throw new TelemetryContractError(
      "Cannot build a logical run record from an empty segment list.",
    );
  }

  const first = segments[0]!;
  segments.forEach((segment, index) => {
    if (segment.segmentIndex !== index) {
      throw new TelemetryContractError(
        `Segments must have contiguous segmentIndex values starting at 0; got ${segment.segmentIndex} at position ${index}.`,
      );
    }
    if (segment.runId !== first.runId) {
      throw new TelemetryContractError(
        `Segment "${segment.segmentId}" belongs to run "${segment.runId}", expected "${first.runId}".`,
      );
    }
    if (segment.threadId !== first.threadId) {
      throw new TelemetryContractError(
        `Segment "${segment.segmentId}" belongs to thread "${segment.threadId}", expected "${first.threadId}".`,
      );
    }
    if (segment.profileId !== first.profileId) {
      throw new TelemetryContractError(
        `Segment "${segment.segmentId}" uses profile "${segment.profileId}", expected "${first.profileId}".`,
      );
    }
    if (segment.contentMode !== first.contentMode) {
      throw new TelemetryContractError(
        `Segment "${segment.segmentId}" uses contentMode "${segment.contentMode}", expected "${first.contentMode}".`,
      );
    }
    if (segment.previewLimit !== first.previewLimit) {
      throw new TelemetryContractError(
        `Segment "${segment.segmentId}" uses previewLimit ${segment.previewLimit}, expected ${first.previewLimit}.`,
      );
    }
    if (index > 0) {
      const previous = segments[index - 1]!;
      if (previous.status !== "interrupted") {
        throw new TelemetryContractError(
          `Segment ${index} follows a "${previous.status}" segment; only an interrupted segment can be resumed.`,
        );
      }
      if (!segment.events.some((event) => event.type === "hitl_resume")) {
        throw new TelemetryContractError(
          `Resumed segment ${index} must contain a hitl_resume event.`,
        );
      }
    }
  });
}

/**
 * Builds the logical run representation from segment records. Segments are
 * sorted by segmentIndex and must form a contiguous sequence starting at 0.
 */
export function buildRunRecord(inputSegments: RunSegmentRecord[]): RunRecord {
  const segments = inputSegments
    .map((segment) => RunSegmentRecordSchema.parse(segment))
    .sort((left, right) => left.segmentIndex - right.segmentIndex);
  validateSegmentSequence(segments);

  const first = segments[0]!;
  const last = segments[segments.length - 1]!;
  let durationMs = 0;
  let waitedMs = 0;
  let redactions = 0;

  segments.forEach((segment, index) => {
    durationMs += segment.durationMs;
    redactions += segment.redactions;
    if (index > 0) {
      const previous = segments[index - 1]!;
      waitedMs += Math.max(
        0,
        Date.parse(segment.startedAt) - Date.parse(previous.endedAt),
      );
    }
  });

  return RunRecordSchema.parse({
    schemaVersion: RUN_TELEMETRY_SCHEMA_VERSION,
    runId: first.runId,
    threadId: first.threadId,
    profileId: first.profileId,
    models: first.models,
    status: last.status,
    hitlPaused: last.hitlPaused,
    startedAt: first.startedAt,
    endedAt: last.endedAt,
    durationMs,
    waitedMs,
    segments,
    usage: last.usage.accumulated,
    tools: last.tools.accumulated,
    contentMode: first.contentMode,
    previewLimit: first.previewLimit,
    redactions,
  });
}

export function groupRunSegments(records: RunSegmentRecord[]): RunRecord[] {
  const parsed = records.map((record) => RunSegmentRecordSchema.parse(record));
  const groups = new Map<string, RunSegmentRecord[]>();

  for (const record of parsed) {
    const group = groups.get(record.runId);
    if (group) {
      group.push(record);
    } else {
      groups.set(record.runId, [record]);
    }
  }

  return Array.from(groups.values(), (segments) => buildRunRecord(segments));
}
