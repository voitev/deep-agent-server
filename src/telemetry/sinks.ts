import { appendFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  serializeRunSegmentRecord,
  type RunSegmentRecord,
} from "./schema.js";

/**
 * Output port for finalized telemetry segments. Sinks are best-effort: the
 * caller must not wait for them and sink failures must never fail or slow down
 * the agent run.
 */
export interface RunLogSink {
  readonly name: string;
  write(record: RunSegmentRecord): void | Promise<void>;
  flush?(): Promise<void>;
}

function logSinkError(name: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : "unknown error";
  console.error(`[telemetry] ${name} sink failed: ${detail}`);
}

/**
 * Writes one structured JSON line per segment to stdout.
 */
export class ConsoleRunLogSink implements RunLogSink {
  readonly name = "console";

  write(record: RunSegmentRecord): void {
    try {
      console.log(serializeRunSegmentRecord(record));
    } catch (error) {
      logSinkError(this.name, error);
    }
  }
}

/**
 * Append-only JSONL file sink. The directory is created lazily; each record
 * is serialized with the strict schema and appended as one line. Writes are
 * serialized in a promise queue and never throw into the caller.
 */
export class JsonlFileRunLogSink implements RunLogSink {
  readonly name = "jsonl";
  readonly filePath: string;
  private queue: Promise<void> = Promise.resolve();
  private directoryReady?: Promise<void>;

  constructor(path: string) {
    this.filePath = resolve(path);
  }

  private ensureDirectory(): Promise<void> {
    if (!this.directoryReady) {
      this.directoryReady = mkdir(dirname(this.filePath), {
        recursive: true,
      }).then(
        () => undefined,
        (error) => {
          this.directoryReady = undefined;
          throw error;
        },
      );
    }
    return this.directoryReady;
  }

  write(record: RunSegmentRecord): void {
    let line: string;
    try {
      line = `${serializeRunSegmentRecord(record)}\n`;
    } catch (error) {
      logSinkError(this.name, error);
      return;
    }

    const task = async () => {
      await this.ensureDirectory();
      await appendFile(this.filePath, line, {
        encoding: "utf8",
        flag: "a",
      });
    };
    this.queue = this.queue.then(task).catch((error) => {
      logSinkError(this.name, error);
    });
  }

  flush(): Promise<void> {
    return this.queue;
  }
}

/**
 * Dispatches a record to every configured sink without awaiting or throwing.
 * Synchronous throws and rejected promises are caught and logged.
 */
export function writeRecordToSinks(
  sinks: readonly RunLogSink[],
  record: RunSegmentRecord,
): void {
  for (const sink of sinks) {
    try {
      const result = sink.write(record);
      if (
        result &&
        typeof (result as Promise<void>).catch === "function"
      ) {
        void (result as Promise<void>).catch((error) => {
          logSinkError(sink.name, error);
        });
      }
    } catch (error) {
      logSinkError(sink.name, error);
    }
  }
}

export function createRunLogSinkWriter(
  sinks: readonly RunLogSink[],
): (record: RunSegmentRecord) => void {
  return (record) => {
    writeRecordToSinks(sinks, record);
  };
}
