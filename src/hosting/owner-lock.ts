import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export class OwnerLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerLockError";
  }
}

export interface OwnerLock {
  release(): void;
}

interface LockFile {
  pid: number;
  token: string;
  startedAt: string;
  /** Process start timestamp in ms; absent in lock files written before this field existed. */
  processStartedAtMs?: number;
}

// Stable approximation of this process's start time on the host clock.
const PROCESS_STARTED_AT_MS = Date.now() - Math.round(process.uptime() * 1000);

// Tokens of lock files currently held by this process. Used to tell a live
// in-process owner apart from a stale lock left by a previous incarnation
// that reused the same PID (e.g. PID 1 after a container restart).
const activeTokens = new Set<string>();

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLock(lockPath: string): LockFile | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<LockFile>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.token === "string" &&
      typeof parsed.startedAt === "string"
    ) {
      return {
        pid: parsed.pid,
        token: parsed.token,
        startedAt: parsed.startedAt,
        ...(typeof parsed.processStartedAtMs === "number"
          ? { processStartedAtMs: parsed.processStartedAtMs }
          : {}),
      };
    }
  } catch {
    // Invalid or partial lock files are treated as stale.
  }
  return undefined;
}

function isOwnedByLiveProcess(existing: LockFile): boolean {
  if (existing.pid !== process.pid) {
    return isProcessAlive(existing.pid);
  }

  if (
    existing.processStartedAtMs !== undefined &&
    existing.processStartedAtMs !== PROCESS_STARTED_AT_MS
  ) {
    return false;
  }

  // A lock written by this process incarnation is live only while its owner
  // still holds the token in memory.
  return activeTokens.has(existing.token);
}

/**
 * A SQLite file is not process-exclusive by itself. This lock gives the agent
 * server one owner for a data directory and leaves a readable PID for the
 * operator. A crashed process leaves a stale lock that the next start removes.
 */
export function acquireOwnerLock(lockPath: string): OwnerLock {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const payload: LockFile = {
    pid: process.pid,
    token,
    startedAt: new Date().toISOString(),
    processStartedAtMs: PROCESS_STARTED_AT_MS,
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      activeTokens.add(token);
      return {
        release() {
          try {
            const current = readLock(lockPath);
            if (current?.token !== token) return;
            try {
              fs.unlinkSync(lockPath);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
          } finally {
            activeTokens.delete(token);
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = readLock(lockPath);
      if (existing && isOwnedByLiveProcess(existing)) {
        throw new OwnerLockError(
          `Data path is already owned by agent process ${existing.pid} (${existing.startedAt}).`,
        );
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
      }
    }
  }

  throw new OwnerLockError(`Could not acquire the agent data lock at ${lockPath}.`);
}
