import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TelemetryConfigError,
  createRunLogSinks,
  readTelemetryConfig,
} from "./config.js";
import {
  ConsoleRunLogSink,
  JsonlFileRunLogSink,
  createRunLogSinkWriter,
  writeRecordToSinks,
  type RunLogSink,
} from "./sinks.js";
import {
  RunSegmentRecordSchema,
  parseRunSegmentRecord,
  type RunSegmentRecord,
} from "./schema.js";

const START = "2026-12-17T10:00:00.000Z";
const END = "2026-12-17T10:00:01.000Z";

function makeRecord(overrides: Record<string, unknown> = {}): RunSegmentRecord {
  return RunSegmentRecordSchema.parse({
    schemaVersion: 1,
    runId: "run-1",
    segmentId: "segment-1",
    segmentIndex: 0,
    threadId: "thread-1",
    graphId: "agent",
    assistantId: "agent",
    profileId: "default",
    models: {
      agent: {
        id: "deepseek-flash",
        provider: "openrouter",
        model: "deepseek/deepseek-v4.1-flash-1017",
      },
    },
    status: "success",
    hitlPaused: false,
    startedAt: START,
    endedAt: END,
    durationMs: 1000,
    events: [],
    usage: {
      segment: { llmCalls: 0, visionCalls: 0, transcriptionCalls: 0 },
      accumulated: { llmCalls: 0, visionCalls: 0, transcriptionCalls: 0 },
    },
    tools: {
      segment: {
        calls: 0,
        success: 0,
        error: 0,
        timeout: 0,
        cancelled: 0,
        byName: {},
      },
      accumulated: {
        calls: 0,
        success: 0,
        error: 0,
        timeout: 0,
        cancelled: 0,
        byName: {},
      },
    },
    contentMode: "preview",
    previewLimit: 400,
    redactions: 0,
    input: {
      role: "user",
      chars: 2,
      text: "hi",
      attachments: [],
    },
    ...overrides,
  });
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "run-telemetry-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("telemetry env configuration (C3.3)", () => {
  it("uses v1 defaults when telemetry env is unset", () => {
    expect(readTelemetryConfig({})).toEqual({
      sink: "console",
      contentMode: "preview",
      previewLimit: 400,
    });
  });

  it("opts into JSONL when only the path is set and respects explicit sinks", () => {
    expect(
      readTelemetryConfig({ RUN_TELEMETRY_JSONL_PATH: "./.data/run-logs.jsonl" }),
    ).toEqual({
      sink: "both",
      jsonlPath: "./.data/run-logs.jsonl",
      contentMode: "preview",
      previewLimit: 400,
    });

    expect(
      readTelemetryConfig({
        RUN_TELEMETRY_SINK: "console",
        RUN_TELEMETRY_JSONL_PATH: "./.data/run-logs.jsonl",
      }),
    ).toMatchObject({ sink: "console", jsonlPath: "./.data/run-logs.jsonl" });

    expect(
      readTelemetryConfig({
        RUN_TELEMETRY_SINK: "jsonl",
        RUN_TELEMETRY_JSONL_PATH: "logs/telemetry.jsonl",
      }),
    ).toMatchObject({ sink: "jsonl", jsonlPath: "logs/telemetry.jsonl" });

    expect(
      readTelemetryConfig({
        RUN_TELEMETRY_SINK: "both",
        RUN_TELEMETRY_JSONL_PATH: "logs/telemetry.jsonl",
      }),
    ).toMatchObject({ sink: "both" });

    expect(
      readTelemetryConfig({
        RUN_TELEMETRY_SINK: "off",
        RUN_TELEMETRY_JSONL_PATH: "logs/telemetry.jsonl",
      }),
    ).toMatchObject({ sink: "off" });
  });

  it("parses content mode and preview limit with whitespace and case", () => {
    expect(
      readTelemetryConfig({
        RUN_TELEMETRY_SINK: " CONSOLE ",
        RUN_TELEMETRY_CONTENT_MODE: " FULL ",
        RUN_TELEMETRY_PREVIEW_LIMIT: " 350 ",
      }),
    ).toEqual({
      sink: "console",
      contentMode: "full",
      previewLimit: 350,
    });
  });

  it("rejects invalid telemetry env values with clear errors", () => {
    expect(() =>
      readTelemetryConfig({ RUN_TELEMETRY_SINK: "file" }),
    ).toThrow(TelemetryConfigError);
    expect(() =>
      readTelemetryConfig({ RUN_TELEMETRY_SINK: "jsonl" }),
    ).toThrow(/RUN_TELEMETRY_JSONL_PATH is required/);
    expect(() =>
      readTelemetryConfig({ RUN_TELEMETRY_SINK: "both" }),
    ).toThrow(/RUN_TELEMETRY_JSONL_PATH is required/);
    expect(() =>
      readTelemetryConfig({ RUN_TELEMETRY_CONTENT_MODE: "redacted" }),
    ).toThrow(/RUN_TELEMETRY_CONTENT_MODE/);
    expect(() =>
      readTelemetryConfig({ RUN_TELEMETRY_PREVIEW_LIMIT: "0" }),
    ).toThrow(/RUN_TELEMETRY_PREVIEW_LIMIT/);
    expect(() =>
      readTelemetryConfig({ RUN_TELEMETRY_PREVIEW_LIMIT: "abc" }),
    ).toThrow(/RUN_TELEMETRY_PREVIEW_LIMIT/);
    expect(() =>
      readTelemetryConfig({ RUN_TELEMETRY_PREVIEW_LIMIT: "-10" }),
    ).toThrow(/RUN_TELEMETRY_PREVIEW_LIMIT/);
  });

  it("creates sink sets for each sink mode", () => {
    expect(createRunLogSinks(readTelemetryConfig({}))).toHaveLength(1);
    expect(
      createRunLogSinks(readTelemetryConfig({}))[0],
    ).toBeInstanceOf(ConsoleRunLogSink);
    expect(
      createRunLogSinks(
        readTelemetryConfig({ RUN_TELEMETRY_SINK: "jsonl", RUN_TELEMETRY_JSONL_PATH: "x.jsonl" }),
      )[0],
    ).toBeInstanceOf(JsonlFileRunLogSink);
    expect(
      createRunLogSinks(
        readTelemetryConfig({ RUN_TELEMETRY_SINK: "both", RUN_TELEMETRY_JSONL_PATH: "x.jsonl" }),
      ),
    ).toHaveLength(2);
    expect(
      createRunLogSinks(readTelemetryConfig({ RUN_TELEMETRY_SINK: "off" })),
    ).toEqual([]);
  });
});

describe("RunLogSink implementations (C3.1, C3.2)", () => {
  it("prints one structured JSON line per segment to console", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const record = makeRecord();
    const sink = new ConsoleRunLogSink();

    sink.write(record);

    expect(log).toHaveBeenCalledTimes(1);
    const line = log.mock.calls[0]?.[0] as string;
    expect(line).not.toContain("\n");
    const parsed = parseRunSegmentRecord(JSON.parse(line));
    expect(parsed).toEqual(record);
  });

  it("appends validated JSONL records, creating directories lazily without truncating", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "nested", "logs", "run-logs.jsonl");
    const sink = new JsonlFileRunLogSink(filePath);

    const first = makeRecord({ runId: "run-1", segmentId: "seg-1" });
    const second = makeRecord({
      runId: "run-2",
      segmentId: "seg-2",
      threadId: "thread-2",
    });
    sink.write(first);
    sink.write(second);
    await sink.flush();

    const initial = (await readFile(filePath, "utf8"))
      .trimEnd()
      .split("\n");
    expect(initial).toHaveLength(2);
    expect(parseRunSegmentRecord(JSON.parse(initial[0]))).toEqual(first);
    expect(parseRunSegmentRecord(JSON.parse(initial[1]))).toEqual(second);

    const third = makeRecord({ runId: "run-3", segmentId: "seg-3" });
    const secondSink = new JsonlFileRunLogSink(filePath);
    secondSink.write(third);
    await secondSink.flush();

    const lines = (await readFile(filePath, "utf8")).trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(parseRunSegmentRecord(JSON.parse(lines[0]))).toEqual(first);
    expect(parseRunSegmentRecord(JSON.parse(lines[2]))).toEqual(third);
  });

  it("logs JSONL sink failures without throwing into the run", async () => {
    const dir = await makeTempDir();
    const blocker = join(dir, "not-a-directory");
    await writeFile(blocker, "file", "utf8");
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const sink = new JsonlFileRunLogSink(
      join(blocker, "nested", "run-logs.jsonl"),
    );

    expect(() => sink.write(makeRecord())).not.toThrow();
    await sink.flush();

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[telemetry] jsonl sink failed:"),
    );
  });

  it("dispatches to all sinks without awaiting or masking sync/async failures", async () => {
    const received: RunSegmentRecord[] = [];
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const syncThrow: RunLogSink = {
      name: "sync",
      write() {
        throw new Error("sync failure");
      },
    };
    const asyncReject: RunLogSink = {
      name: "async",
      async write() {
        throw new Error("async failure");
      },
    };
    const good: RunLogSink = {
      name: "good",
      write(record) {
        received.push(record);
      },
    };
    const record = makeRecord();

    expect(() =>
      writeRecordToSinks([syncThrow, asyncReject, good], record),
    ).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();

    expect(received).toEqual([record]);
    expect(errorSpy).toHaveBeenCalledWith(
      "[telemetry] sync sink failed: sync failure",
    );
    expect(errorSpy).toHaveBeenCalledWith(
      "[telemetry] async sink failed: async failure",
    );

    const writer = createRunLogSinkWriter([good]);
    const second = makeRecord({ runId: "run-writer" });
    writer(second);
    expect(received).toEqual([record, second]);
  });
});
