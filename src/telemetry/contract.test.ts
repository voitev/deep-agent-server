import { describe, expect, it } from "vitest";

import {
  TelemetryContractError,
  allocateNewQuestionSegment,
  allocateResumeSegment,
  buildRunRecord,
  createEmptyToolCounters,
  createEmptyUsageCounters,
  finishSegmentState,
  groupRunSegments,
} from "./contract.js";
import {
  PersistedTelemetryStateSchema,
  RunRecordSchema,
  RunSegmentRecordSchema,
  type PersistedTelemetryState,
  type RunSegmentRecord,
} from "./schema.js";

const T0 = "2026-12-17T10:00:00.000Z";
const T1 = "2026-12-17T10:00:01.000Z";
const T2 = "2026-12-17T10:00:06.000Z";
const T3 = "2026-12-17T10:00:08.000Z";

const agentModel = {
  id: "deepseek-flash",
  provider: "openrouter",
  model: "deepseek/deepseek-v4.1-flash-1017",
};

function usage(overrides: Record<string, unknown> = {}) {
  return {
    llmCalls: 0,
    visionCalls: 0,
    transcriptionCalls: 0,
    ...overrides,
  };
}

function tools(overrides: Record<string, unknown> = {}) {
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

function interruptedSegment(
  overrides: Record<string, unknown> = {},
): RunSegmentRecord {
  return RunSegmentRecordSchema.parse({
    schemaVersion: 1,
    runId: "run-1",
    segmentId: "segment-1",
    segmentIndex: 0,
    threadId: "thread-1",
    graphId: "agent",
    assistantId: "agent",
    profileId: "default",
    models: { agent: agentModel },
    status: "interrupted",
    hitlPaused: true,
    startedAt: T0,
    endedAt: T1,
    durationMs: 1000,
    events: [
      {
        type: "hitl_interrupt",
        at: T1,
        durationMs: 0,
        status: "interrupted",
        actionRequestNames: ["fetch_text"],
      },
    ],
    usage: {
      segment: usage({ llmCalls: 1, inputTokens: 10, outputTokens: 5 }),
      accumulated: usage({ llmCalls: 1, inputTokens: 10, outputTokens: 5 }),
    },
    tools: {
      segment: tools(),
      accumulated: tools(),
    },
    contentMode: "preview",
    previewLimit: 400,
    redactions: 1,
    input: {
      role: "user",
      chars: 11,
      text: "hello world",
      attachments: [],
    },
    ...overrides,
  });
}

function resumedSegment(
  overrides: Record<string, unknown> = {},
): RunSegmentRecord {
  return RunSegmentRecordSchema.parse({
    schemaVersion: 1,
    runId: "run-1",
    segmentId: "segment-2",
    segmentIndex: 1,
    threadId: "thread-1",
    graphId: "agent",
    assistantId: "agent",
    profileId: "default",
    models: { agent: agentModel },
    status: "success",
    hitlPaused: false,
    startedAt: T2,
    endedAt: T3,
    durationMs: 2000,
    events: [
      {
        type: "hitl_resume",
        at: T2,
        durationMs: 0,
        status: "success",
        decisionTypes: ["approve"],
        waitedMs: 5000,
      },
      {
        type: "agent_step",
        at: T2,
        durationMs: 2000,
        status: "success",
        step: 1,
        name: "agent",
        kind: "node",
      },
    ],
    usage: {
      segment: usage({ llmCalls: 1, inputTokens: 5, outputTokens: 5 }),
      accumulated: usage({ llmCalls: 2, inputTokens: 15, outputTokens: 10 }),
    },
    tools: {
      segment: tools(),
      accumulated: tools(),
    },
    contentMode: "preview",
    previewLimit: 400,
    redactions: 2,
    ...overrides,
  });
}

function simpleSegment(
  overrides: Record<string, unknown> = {},
): RunSegmentRecord {
  return RunSegmentRecordSchema.parse({
    schemaVersion: 1,
    runId: "run-2",
    segmentId: "segment-r2",
    segmentIndex: 0,
    threadId: "thread-2",
    graphId: "agent",
    assistantId: "agent",
    profileId: "default",
    models: { agent: agentModel },
    status: "success",
    hitlPaused: false,
    startedAt: T0,
    endedAt: T1,
    durationMs: 1000,
    events: [],
    usage: { segment: usage(), accumulated: usage() },
    tools: { segment: tools(), accumulated: tools() },
    contentMode: "preview",
    previewLimit: 400,
    redactions: 0,
    input: { role: "user", chars: 1, text: "x", attachments: [] },
    ...overrides,
  });
}

function persistedState(
  overrides: Partial<PersistedTelemetryState> = {},
): PersistedTelemetryState {
  return PersistedTelemetryStateSchema.parse({
    schemaVersion: 1,
    runId: "run-1",
    profileId: "default",
    models: { agent: agentModel },
    nextSegmentIndex: 1,
    usage: createEmptyUsageCounters(),
    tools: createEmptyToolCounters(),
    currentSegmentId: "segment-1",
    currentSegmentIndex: 0,
    lastSegmentStartedAt: T0,
    ...overrides,
  });
}

describe("telemetry contract helpers (C1.2)", () => {
  it("starts a new logical run on a new question and resets counters", () => {
    const previous = persistedState({
      runId: "old-run",
      usage: createEmptyUsageCounters({
        llmCalls: 3,
        inputTokens: 100,
      }),
      lastSegmentEndedAt: T1,
      lastSegmentStatus: "success",
    });

    const allocation = allocateNewQuestionSegment(previous, {
      profileId: "default",
      models: { agent: agentModel },
      startedAt: T0,
      runId: "new-run",
      segmentId: "new-segment",
    });

    expect(allocation.segment).toEqual({
      runId: "new-run",
      segmentId: "new-segment",
      segmentIndex: 0,
    });
    expect(allocation.state).toEqual({
      schemaVersion: 1,
      runId: "new-run",
      profileId: "default",
      models: { agent: agentModel },
      nextSegmentIndex: 1,
      usage: createEmptyUsageCounters(),
      tools: createEmptyToolCounters(),
      currentSegmentId: "new-segment",
      currentSegmentIndex: 0,
      lastSegmentStartedAt: T0,
    });
    expect(PersistedTelemetryStateSchema.safeParse(allocation.state).success).toBe(
      true,
    );
  });

  it("creates a new run from scratch and rejects profile changes mid-thread", () => {
    const first = allocateNewQuestionSegment(undefined, {
      profileId: "default",
      models: { agent: agentModel },
      startedAt: T0,
    });
    expect(first.segment.runId).toBeTruthy();
    expect(first.segment.segmentId).toBeTruthy();
    expect(first.segment.segmentIndex).toBe(0);

    expect(() =>
      allocateNewQuestionSegment(first.state, {
        profileId: "example",
        models: { agent: agentModel },
        startedAt: T0,
      }),
    ).toThrow(TelemetryContractError);
  });

  it("allocates the next segment for resume with the same runId", () => {
    const state = persistedState({
      nextSegmentIndex: 2,
      currentSegmentId: "segment-1",
      usage: createEmptyUsageCounters({ llmCalls: 1, inputTokens: 10 }),
      lastSegmentStatus: "interrupted",
      lastSegmentEndedAt: T1,
    });

    const allocation = allocateResumeSegment(state, {
      startedAt: T2,
      segmentId: "segment-2",
    });

    expect(allocation.segment).toEqual({
      runId: "run-1",
      segmentId: "segment-2",
      segmentIndex: 2,
    });
    expect(allocation.state.runId).toBe("run-1");
    expect(allocation.state.nextSegmentIndex).toBe(3);
    expect(allocation.state.currentSegmentId).toBe("segment-2");
    expect(allocation.state.currentSegmentIndex).toBe(2);
    expect(allocation.state.lastSegmentStartedAt).toBe(T2);
    expect(allocation.state.lastSegmentEndedAt).toBeUndefined();
    expect(allocation.state.lastSegmentStatus).toBeUndefined();
    expect(allocation.state.usage).toEqual(
      createEmptyUsageCounters({ llmCalls: 1, inputTokens: 10 }),
    );
  });

  it("allows resume when a partial interrupted segment was never marked finished", () => {
    const state = persistedState();
    const allocation = allocateResumeSegment(state, {
      startedAt: T2,
      segmentId: "segment-2",
    });
    expect(allocation.segment.segmentIndex).toBe(1);
    expect(allocation.segment.runId).toBe(state.runId);
  });

  it("rejects resume after a non-interrupted terminal segment", () => {
    for (const status of ["success", "error", "cancelled"] as const) {
      expect(() =>
        allocateResumeSegment(
          persistedState({ lastSegmentStatus: status }),
          { startedAt: T2 },
        ),
      ).toThrow(TelemetryContractError);
    }
  });

  it("finishes the active segment and persists only counters/correlation", () => {
    const state = persistedState({ currentSegmentId: "segment-1" });
    const next = finishSegmentState(state, {
      segmentId: "segment-1",
      status: "success",
      endedAt: T1,
      usage: {
        segment: usage({ llmCalls: 1 }),
        accumulated: usage({ llmCalls: 1, inputTokens: 12 }),
      },
      tools: {
        segment: tools({ calls: 1, success: 1 }),
        accumulated: tools({ calls: 1, success: 1 }),
      },
    });

    expect(next.lastSegmentStatus).toBe("success");
    expect(next.lastSegmentEndedAt).toBe(T1);
    expect(next.usage).toEqual(usage({ llmCalls: 1, inputTokens: 12 }));
    expect(next.tools).toEqual(tools({ calls: 1, success: 1 }));
    expect(PersistedTelemetryStateSchema.safeParse(next).success).toBe(true);

    expect(() =>
      finishSegmentState(state, {
        segmentId: "other",
        status: "success",
        endedAt: T1,
        usage: {
          segment: usage(),
          accumulated: usage(),
        },
        tools: {
          segment: tools(),
          accumulated: tools(),
        },
      }),
    ).toThrow(TelemetryContractError);
  });

  it("rejects content fields in persisted checkpoint state", () => {
    const state = persistedState();
    expect(
      PersistedTelemetryStateSchema.safeParse({ ...state, events: [] }).success,
    ).toBe(false);
    expect(
      PersistedTelemetryStateSchema.safeParse({
        ...state,
        input: { role: "user", chars: 1, attachments: [] },
      }).success,
    ).toBe(false);
  });
});

describe("logical run grouping (C1.1/C1.2)", () => {
  it("builds a logical run from interrupted + resumed segments", () => {
    const record = buildRunRecord([resumedSegment(), interruptedSegment()]);

    expect(record.runId).toBe("run-1");
    expect(record.status).toBe("success");
    expect(record.hitlPaused).toBe(false);
    expect(record.startedAt).toBe(T0);
    expect(record.endedAt).toBe(T3);
    expect(record.durationMs).toBe(3000);
    expect(record.waitedMs).toBe(5000);
    expect(record.redactions).toBe(3);
    expect(record.segments.map((segment) => segment.segmentIndex)).toEqual([
      0, 1,
    ]);
    expect(record.usage).toEqual(
      usage({ llmCalls: 2, inputTokens: 15, outputTokens: 10 }),
    );
    expect(RunRecordSchema.safeParse(record).success).toBe(true);
  });

  it("groups interleaved segments by runId", () => {
    const records = [
      resumedSegment(),
      simpleSegment(),
      interruptedSegment(),
    ];
    const runs = groupRunSegments(records);

    expect(runs).toHaveLength(2);
    expect(runs.find((run) => run.runId === "run-1")?.segments).toHaveLength(2);
    expect(runs.find((run) => run.runId === "run-2")?.segments).toHaveLength(1);
  });

  it("rejects non-contiguous, mismatched and invalid resume sequences", () => {
    expect(() =>
      buildRunRecord([
        interruptedSegment(),
        resumedSegment({ segmentIndex: 2 }),
      ]),
    ).toThrow(TelemetryContractError);

    expect(() =>
      buildRunRecord([
        interruptedSegment(),
        resumedSegment({ runId: "other-run" }),
      ]),
    ).toThrow(TelemetryContractError);

    expect(() =>
      buildRunRecord([
        interruptedSegment(),
        resumedSegment({ threadId: "other-thread" }),
      ]),
    ).toThrow(TelemetryContractError);

    expect(() =>
      buildRunRecord([
        interruptedSegment(),
        resumedSegment({ contentMode: "full" }),
      ]),
    ).toThrow(TelemetryContractError);

    expect(() =>
      buildRunRecord([
        interruptedSegment(),
        resumedSegment({
          events: [
            {
              type: "agent_step",
              at: T2,
              durationMs: 2000,
              status: "success",
              step: 1,
              name: "agent",
              kind: "node",
            },
          ],
        }),
      ]),
    ).toThrow(TelemetryContractError);

    const successFirst = simpleSegment({ runId: "run-1", threadId: "thread-1" });
    expect(() => buildRunRecord([successFirst, resumedSegment()])).toThrow(
      TelemetryContractError,
    );

    expect(() => buildRunRecord([])).toThrow(TelemetryContractError);

    expect(() =>
      buildRunRecord([
        interruptedSegment({
          endedAt: T2,
          durationMs: 6000,
        }),
        resumedSegment({ startedAt: T1 }),
      ]),
    ).toThrow();
  });
});
