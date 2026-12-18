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
}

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
      return { pid: parsed.pid, token: parsed.token, startedAt: parsed.startedAt };
    }
  } catch {
    // Invalid or partial lock files are treated as stale.
  }
  return undefined;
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
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return {
        release() {
          const current = readLock(lockPath);
          if (current?.token !== token) return;
          try {
            fs.unlinkSync(lockPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = readLock(lockPath);
      if (existing && isProcessAlive(existing.pid)) {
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
