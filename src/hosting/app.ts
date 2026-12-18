import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { createEmbedServer, ThreadSaver } from "@langchain/langgraph-api/experimental/embed";
import type { HostingConfig } from "./config.js";
import { acquireOwnerLock } from "./owner-lock.js";
import {
  SqliteHostingRepository,
  type HostingThreadStatus,
  type StoredThread,
} from "./repository.js";
import { withRunLifecycle, type HostingFetch } from "./run-lifecycle.js";

type GraphRegistry = Parameters<typeof createEmbedServer>[0]["graph"];

export interface HostingAppOptions {
  config: HostingConfig;
  graphs: Record<string, unknown>;
}

export interface HostingApp {
  fetch: HostingFetch;
  close(): Promise<void>;
}

interface SearchPayload {
  limit: number;
  offset: number;
  sortBy: "created_at" | "updated_at";
  sortOrder: "asc" | "desc";
  metadata?: Record<string, unknown>;
  statuses?: HostingThreadStatus[];
}

const THREAD_STATUSES = new Set<HostingThreadStatus>([
  "idle",
  "busy",
  "interrupted",
  "error",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function parseStatuses(value: unknown): HostingThreadStatus[] | undefined {
  if (typeof value === "string") {
    return THREAD_STATUSES.has(value as HostingThreadStatus)
      ? [value as HostingThreadStatus]
      : [];
  }
  if (Array.isArray(value)) {
    const statuses = value.filter(
      (item): item is HostingThreadStatus =>
        typeof item === "string" &&
        THREAD_STATUSES.has(item as HostingThreadStatus),
    );
    return statuses.length > 0 ? statuses : [];
  }
  return undefined;
}

function parseSearchPayload(raw: unknown): SearchPayload {
  const body = isRecord(raw) ? raw : {};
  return {
    limit: parseInteger(body.limit, 10, 0, 1000),
    offset: parseInteger(body.offset, 0, 0, Number.MAX_SAFE_INTEGER),
    sortBy: body.sort_by === "created_at" ? "created_at" : "updated_at",
    sortOrder: body.sort_order === "asc" ? "asc" : "desc",
    metadata: isRecord(body.metadata) ? body.metadata : undefined,
    statuses: parseStatuses(body.status),
  };
}

function createAssistant(graphId: string, now: string): Record<string, unknown> {
  return {
    assistant_id: graphId,
    graph_id: graphId,
    name: graphId,
    description: null,
    created_at: now,
    updated_at: now,
    version: 1,
    config: {},
    context: {},
    metadata: { created_by: "system" },
  };
}

function projectStatus(
  persisted: HostingThreadStatus,
  interrupted: boolean,
): HostingThreadStatus {
  if (interrupted) return "interrupted";
  if (persisted === "busy") return "busy";
  if (persisted === "error") return "error";
  return "idle";
}

interface ProjectedState {
  values: Record<string, unknown>;
  interrupted: boolean;
}

async function projectThread(
  thread: StoredThread,
  readState: (threadId: string) => Promise<ProjectedState>,
): Promise<Record<string, unknown>> {
  let state: ProjectedState = { values: {}, interrupted: false };
  try {
    state = await readState(thread.thread_id);
  } catch (error) {
    console.error(`Failed to read state for thread ${thread.thread_id}`, error);
  }

  return {
    thread_id: thread.thread_id,
    created_at: thread.created_at,
    updated_at: thread.updated_at,
    metadata: thread.metadata,
    status: projectStatus(thread.status, state.interrupted),
    values: state.values,
  };
}

/**
 * Builds the HTTP app from the official embed server plus the small app-owned
 * surfaces it does not provide: assistant discovery, status-aware thread
 * search, deletion of checkpoint rows, and persistent run lifecycle metadata.
 */
export async function createHostingApp(
  options: HostingAppOptions,
): Promise<HostingApp> {
  const { config, graphs } = options;

  const [
    { createEmbedServer },
    { Hono },
    { cors },
    { SqliteSaver },
  ] = await Promise.all([
    import("@langchain/langgraph-api/experimental/embed"),
    import("hono"),
    import("hono/cors"),
    import("@langchain/langgraph-checkpoint-sqlite"),
  ]);

  fs.mkdirSync(path.dirname(config.sqlitePath), { recursive: true });
  const lock = acquireOwnerLock(config.lockPath);
  let db: Database.Database | undefined;
  try {
    db = new Database(config.sqlitePath);
    db.pragma("journal_mode = WAL");
    const saver = new SqliteSaver(db);
    const repository = new SqliteHostingRepository(db, (threadId) =>
      saver.deleteThread(threadId),
    );
    repository.markOrphanedRunsFailed();

    for (const graph of Object.values(graphs)) {
      (graph as { checkpointer?: unknown }).checkpointer = saver;
    }

    const threadSaver = {
      get: async (threadId: string) => repository.getThread(threadId),
      set: async (
        threadId: string,
        setOptions: {
          kind: "put" | "patch";
          metadata?: Record<string, unknown>;
        },
      ) =>
        setOptions.kind === "put"
          ? repository.putThread(threadId, setOptions.metadata)
          : repository.patchThread(threadId, setOptions.metadata),
      delete: (threadId: string) => repository.deleteThread(threadId),
      search: (searchOptions: {
        metadata?: Record<string, unknown>;
        limit: number;
        offset: number;
        sortBy: "created_at" | "updated_at";
        sortOrder: "asc" | "desc";
      }) => repository.search(searchOptions),
    } as unknown as ThreadSaver;

    const embedApp = createEmbedServer({
      graph: graphs as unknown as GraphRegistry,
      threads: threadSaver,
      checkpointer: saver,
    });

    const outer = new Hono();
    outer.use(
      "*",
      cors({
        origin: config.corsOrigins,
        allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        allowHeaders: ["*"],
        credentials: true,
      }),
    );

    const graphIds = Object.keys(graphs);
    const assistantTimestamp = new Date().toISOString();
    const assistants = new Map(
      graphIds.map((graphId) => [
        graphId,
        createAssistant(graphId, assistantTimestamp),
      ]),
    );

    outer.post("/assistants/search", async (c) => {
      const raw = (await c.req.json().catch(() => ({}))) as unknown;
      const body = isRecord(raw) ? raw : {};
      let list = [...assistants.values()];
      if (typeof body.graph_id === "string") {
        list = list.filter((item) => item.graph_id === body.graph_id);
      }
      if (typeof body.assistant_id === "string") {
        list = list.filter((item) => item.assistant_id === body.assistant_id);
      }
      const limit = parseInteger(body.limit, 10, 0, 1000);
      const offset = parseInteger(body.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      return c.json(list.slice(offset, offset + limit));
    });

    outer.get("/assistants/:assistant_id", (c) => {
      const assistant = assistants.get(c.req.param("assistant_id"));
      return assistant
        ? c.json(assistant)
        : c.json({ error: "Assistant not found" }, 404);
    });

    async function readProjectedState(threadId: string): Promise<ProjectedState> {
      const response = await embedApp.request(`/threads/${threadId}/state`);
      if (!response.ok) return { values: {}, interrupted: false };
      const raw = (await response.json()) as unknown;
      const body = isRecord(raw) ? raw : {};
      const values = isRecord(body.values) ? body.values : {};
      const tasks = Array.isArray(body.tasks) ? body.tasks : [];
      return {
        values,
        interrupted: tasks.some(
          (task) =>
            isRecord(task) &&
            Array.isArray(task.interrupts) &&
            task.interrupts.length > 0,
        ),
      };
    }

    outer.post("/threads/search", async (c) => {
      const payload = parseSearchPayload(
        await c.req.json().catch(() => ({})),
      );
      const candidates = repository.allThreadsForSearch(
        payload.metadata,
        payload.sortBy,
        payload.sortOrder,
      );
      const projected = await Promise.all(
        candidates.map((thread) => projectThread(thread, readProjectedState)),
      );
      const filtered = payload.statuses
        ? projected.filter((thread) =>
            payload.statuses?.includes(thread.status as HostingThreadStatus),
          )
        : projected;
      const page = filtered.slice(
        payload.offset,
        payload.offset + payload.limit,
      );
      c.header("X-Pagination-Total", String(filtered.length));
      return c.json(page);
    });

    outer.all("*", (c) => embedApp.fetch(c.req.raw));

    const trackedFetch = withRunLifecycle(
      (request) => outer.fetch(request),
      repository,
    );

    let closed = false;
    return {
      fetch: trackedFetch,
      async close() {
        if (closed) return;
        closed = true;
        try {
          db?.close();
        } finally {
          lock.release();
        }
      },
    };
  } catch (error) {
    try {
      db?.close();
    } finally {
      lock.release();
    }
    throw error;
  }
}
