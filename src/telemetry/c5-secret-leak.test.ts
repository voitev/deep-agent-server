import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TelemetryCollector } from "./collector.js";
import { allocateNewQuestionSegment } from "./contract.js";
import { redactSecrets } from "./redaction.js";
import {
  RunSegmentRecordSchema,
  parseRunSegmentRecord,
  type RunSegmentRecord,
  type TelemetryContentMode,
} from "./schema.js";
import {
  ConsoleRunLogSink,
  JsonlFileRunLogSink,
  writeRecordToSinks,
} from "./sinks.js";

const agentModel = {
  id: "deepseek-flash",
  provider: "openrouter",
  model: "deepseek/deepseek-v4.1-flash-1017",
};

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "run-telemetry-leak-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const SECRETS = [
  "sk-or-v1-c5leak1234567890",
  "lsv2_pt_c5leak1234567890",
  "c5-system-bearer-secret",
  "c5-tool-arg-secret",
  "c5-tool-bearer-secret",
  "c5-tool-result-token",
  "c5-transcription-secret",
  "c5-vision-secret",
  "c5-hitl-token-secret",
  "c5-hitl-key-secret",
  "c5-resume-secret",
  "c5-edited-cookie-secret",
  "c5-resume-bearer-secret",
  "c5-error-bearer-secret",
  "c5-cancel-cookie-secret",
  "C5DATAURIAAAA////",
  "c5-query-secret-value",
];

function collectSensitiveRecord(
  contentMode: TelemetryContentMode,
  previewLimit: number,
): RunSegmentRecord {
  const clock = { now: Date.parse("2026-12-17T13:00:00.000Z") };
  const allocation = allocateNewQuestionSegment(undefined, {
    profileId: "default",
    models: { agent: agentModel },
    startedAt: new Date(clock.now).toISOString(),
    runId: "run-c5",
    segmentId: "segment-c5",
  });
  const collector = new TelemetryCollector({
    threadId: "thread-c5",
    state: allocation.state,
    segment: allocation.segment,
    startedAtMs: clock.now,
    input: {
      role: "user",
      chars: 100,
      ...(contentMode === "metadata"
        ? {}
        : {
            text: `my key ${SECRETS[0]} and message text`,
          }),
      attachments: [],
    },
    options: {
      contentMode,
      previewLimit,
      now: () => {
        clock.now += 10;
        return clock.now;
      },
    },
  });
  const start = clock.now;

  collector.recordLlmCall({
    role: "agent",
    provider: agentModel.provider,
    model: agentModel.model,
    startedAtMs: start,
    endedAtMs: start + 10,
    status: "success",
    streaming: false,
    messages: [
      {
        role: "user",
        content: `Authorization: Bearer ${SECRETS[2]} message`,
      },
    ],
    systemPrompt: `system lsv2_pt_c5leak1234567890 Bearer ${SECRETS[2]}`,
    responseText: `response ${SECRETS[1]} and Bearer ${SECRETS[2]}`,
    usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
  });
  collector.recordToolCall({
    toolName: "fetch_text",
    callId: "call-1",
    startedAtMs: start,
    endedAtMs: start + 10,
    status: "success",
    args: {
      api_key: SECRETS[3],
      authorization: `Bearer ${SECRETS[4]}`,
      url: `https://example.com/file?api_key=${SECRETS[16]}&safe=1`,
      safe: "visible",
    },
    resultText: JSON.stringify({
      token: SECRETS[5],
      note: `data:image/png;base64,${SECRETS[15]}`,
      cookie: "session=hidden",
      safe: true,
    }),
  });
  collector.recordTranscriptionCall({
    provider: "openrouter",
    model: "qwen/qwen3-asr-1.7b",
    format: "webm",
    language: "en",
    usage: { seconds: 2, totalTokens: 10 },
    text: `transcript Bearer ${SECRETS[6]}`,
    startedAtMs: start,
    endedAtMs: start + 10,
    status: "success",
  });
  collector.recordVisionCall({
    provider: "openrouter",
    model: agentModel.model,
    task: `inspect data:image/jpeg;base64,${SECRETS[15]}`,
    responseText: `vision Bearer ${SECRETS[7]}`,
    startedAtMs: start,
    endedAtMs: start + 10,
    status: "success",
  });
  collector.recordHitlInterrupt({
    interruptId: "int-1",
    toolName: "approval",
    callId: "call-2",
    actionRequests: [
      {
        name: "approval",
        args: {
          token: SECRETS[8],
          note: `sk-${SECRETS[9]}`,
          safe: "ok",
        },
      },
    ],
    atMs: start,
  });
  collector.recordHitlResume({
    decisionTypes: ["edit"],
    resumeValue: {
      decisions: [
        {
          type: "edit",
          editedAction: {
            api_key: SECRETS[10],
            safe: "ok",
          },
        },
      ],
    },
    editedAction: {
      headers: { Cookie: `session=${SECRETS[11]}` },
      safe: "ok",
    },
    resumeMessage: `Authorization: Bearer ${SECRETS[12]}`,
    waitedMs: 50,
    atMs: start,
  });
  collector.recordError({
    source: "tool",
    code: "TOOL_ERROR",
    message: `Bearer ${SECRETS[13]} failed`,
    atMs: start,
  });
  collector.recordCancellation({
    reason: "client_disconnected",
    message: `Cookie: session=${SECRETS[14]}`,
    atMs: start,
  });

  return RunSegmentRecordSchema.parse(collector.finalize("success", start + 10));
}

function expectRedactedToken(value: string): void {
  expect(value).toContain("[REDACT");
  const result = redactSecrets(value);
  expect(result.value).toContain("[REDACT");
}

describe("C5.2 secret-leak checks across console and JSONL sinks", () => {
  for (const mode of ["metadata", "preview", "full"] as const) {
    it(`never writes secrets, cookies, tokens or base64 in ${mode} mode`, async () => {
      const record = collectSensitiveRecord(mode, 80);
      const dir = await makeTempDir();
      const filePath = join(dir, "nested", "run-logs.jsonl");
      const logSpy = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const consoleSink = new ConsoleRunLogSink();
      const jsonlSink = new JsonlFileRunLogSink(filePath);

      writeRecordToSinks([consoleSink, jsonlSink], record);
      await jsonlSink.flush();

      const consoleOutput = logSpy.mock.calls
        .map((call) => String(call[0]))
        .join("\n");
      const fileOutput = await readFile(filePath, "utf8");
      const lines = fileOutput.trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(parseRunSegmentRecord(JSON.parse(lines[0]))).toEqual(record);
      expect(consoleOutput).toBe(lines[0]);
      expect(errorSpy).not.toHaveBeenCalled();

      for (const secret of SECRETS) {
        expect(consoleOutput, `${mode} console leaked ${secret}`).not.toContain(
          secret,
        );
        expect(fileOutput, `${mode} jsonl leaked ${secret}`).not.toContain(
          secret,
        );
      }
      const serialized = JSON.stringify(record);
      for (const secret of SECRETS) {
        expect(serialized, `${mode} record leaked ${secret}`).not.toContain(
          secret,
        );
      }
      if (mode !== "metadata") {
        expect(record.redactions).toBeGreaterThan(0);
        expectRedactedToken(fileOutput);
      }
    });
  }
});
