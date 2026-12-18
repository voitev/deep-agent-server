import Database from "better-sqlite3";

export type HostingThreadStatus = "idle" | "busy" | "interrupted" | "error";
export type HostingRunStatus = "pending" | "running" | "success" | "error";

export interface StoredThread {
  thread_id: string;
  metadata: Record<string, unknown>;
  status: HostingThreadStatus;
  created_at: string;
  updated_at: string;
}

export interface ThreadSearchOptions {
  metadata?: Record<string, unknown>;
  status?: HostingThreadStatus;
  limit: number;
  offset: number;
  sortBy: "created_at" | "updated_at";
  sortOrder: "asc" | "desc";
}

export interface ThreadSearchItem {
  thread: StoredThread;
  total: number;
}

interface ThreadRow {
  id: string;
  metadata_json: string;
  status: HostingThreadStatus;
  created_at: string;
  updated_at: string;
}

function parseMetadata(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function metadataMatches(
  metadata: Record<string, unknown>,
  filter: Record<string, unknown> | undefined,
): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(
    ([key, value]) => JSON.stringify(metadata[key]) === JSON.stringify(value),
  );
}

/**
 * App-owned thread/run metadata storage. Graph checkpoints live in the
 * official saver; this repository stores what the saver cannot provide:
 * listing, timestamps, status and assistant linkage. The SQL is intentionally
 * confined to this module so a PostgreSQL adapter can replace it later.
 */
export class SqliteHostingRepository {
  private readonly db: Database.Database;
  private readonly deleteCheckpoints: (threadId: string) => Promise<void>;

  constructor(
    db: Database.Database,
    deleteCheckpoints: (threadId: string) => Promise<void>,
  ) {
    this.db = db;
    this.deleteCheckpoints = deleteCheckpoints;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_threads (
        id TEXT PRIMARY KEY,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'idle',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_runs_thread_id_idx
        ON agent_runs (thread_id, status);
    `);
  }

  private rowToThread(row: ThreadRow): StoredThread {
    return {
      thread_id: row.id,
      metadata: parseMetadata(row.metadata_json),
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  getThread(threadId: string): StoredThread | undefined {
    const row = this.db
      .prepare("SELECT * FROM agent_threads WHERE id = ?")
      .get(threadId) as ThreadRow | undefined;
    return row ? this.rowToThread(row) : undefined;
  }

  listThreads(): StoredThread[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_threads")
      .all() as ThreadRow[];
    return rows.map((row) => this.rowToThread(row));
  }

  putThread(
    threadId: string,
    metadata: Record<string, unknown> | undefined,
  ): StoredThread {
    const now = new Date().toISOString();
    const existing = this.getThread(threadId);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO agent_threads
            (id, metadata_json, status, created_at, updated_at)
           VALUES (?, ?, 'idle', ?, ?)`,
        )
        .run(threadId, JSON.stringify(metadata ?? {}), now, now);
    } else {
      this.db
        .prepare(
          `UPDATE agent_threads
           SET metadata_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(JSON.stringify(metadata ?? {}), now, threadId);
    }
    return this.getThread(threadId) as StoredThread;
  }

  patchThread(
    threadId: string,
    metadata: Record<string, unknown> | undefined,
  ): StoredThread {
    const now = new Date().toISOString();
    const existing = this.getThread(threadId);
    if (!existing) return this.putThread(threadId, metadata);
    const merged = { ...existing.metadata, ...(metadata ?? {}) };
    this.db
      .prepare(
        `UPDATE agent_threads
         SET metadata_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(JSON.stringify(merged), now, threadId);
    return this.getThread(threadId) as StoredThread;
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.deleteCheckpoints(threadId);
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM agent_runs WHERE thread_id = ?").run(threadId);
      this.db.prepare("DELETE FROM agent_threads WHERE id = ?").run(threadId);
    })();
  }

  setThreadStatus(threadId: string, status: HostingThreadStatus): void {
    this.db
      .prepare("UPDATE agent_threads SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, new Date().toISOString(), threadId);
  }

  startRun(runId: string, threadId: string): void {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO agent_runs (run_id, thread_id, status, created_at, updated_at)
           VALUES (?, ?, 'running', ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET
             status = 'running',
             updated_at = excluded.updated_at`,
        )
        .run(runId, threadId, now, now);
      this.setThreadStatus(threadId, "busy");
    })();
  }

  finishRun(runId: string, threadId: string, status: "success" | "error"): void {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE agent_runs SET status = ?, updated_at = ? WHERE run_id = ?")
        .run(status, now, runId);
      const active = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM agent_runs
           WHERE thread_id = ? AND status IN ('pending', 'running')`,
        )
        .get(threadId) as { count: number };
      this.setThreadStatus(
        threadId,
        active.count > 0 ? "busy" : status === "error" ? "error" : "idle",
      );
    })();
  }

  markOrphanedRunsFailed(): void {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE agent_runs SET status = 'error', updated_at = ?
           WHERE status IN ('pending', 'running')`,
        )
        .run(now);
      this.db
        .prepare(
          `UPDATE agent_threads SET status = 'error', updated_at = ?
           WHERE status = 'busy'`,
        )
        .run(now);
    })();
  }

  /** Matches the embed server's ThreadSaver.search callback. */
  async *search(options: {
    metadata?: Record<string, unknown>;
    limit: number;
    offset: number;
    sortBy: "created_at" | "updated_at";
    sortOrder: "asc" | "desc";
  }): AsyncGenerator<ThreadSearchItem> {
    const filtered = this.sortAndFilter({
      ...options,
      status: undefined,
    });
    for (const thread of filtered.slice(options.offset, options.offset + options.limit)) {
      yield { thread, total: filtered.length };
    }
  }

  searchForUi(options: ThreadSearchOptions): {
    threads: StoredThread[];
    total: number;
  } {
    const filtered = this.sortAndFilter(options);
    return {
      threads: filtered.slice(options.offset, options.offset + options.limit),
      total: filtered.length,
    };
  }

  allThreadsForSearch(
    metadata: Record<string, unknown> | undefined,
    sortBy: "created_at" | "updated_at",
    sortOrder: "asc" | "desc",
  ): StoredThread[] {
    return this.sortAndFilter({
      metadata,
      sortBy,
      sortOrder,
      limit: 0,
      offset: 0,
    });
  }

  private sortAndFilter(options: ThreadSearchOptions): StoredThread[] {
    const filtered = this.listThreads().filter((thread) => {
      if (!metadataMatches(thread.metadata, options.metadata)) return false;
      if (options.status && thread.status !== options.status) return false;
      return true;
    });
    const field = options.sortBy === "updated_at" ? "updated_at" : "created_at";
    filtered.sort((a, b) =>
      options.sortOrder === "asc"
        ? a[field].localeCompare(b[field])
        : b[field].localeCompare(a[field]),
    );
    return filtered;
  }
}
