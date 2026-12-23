import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@langchain/langgraph-sdk";
import { AIMessage } from "@langchain/core/messages";
import {
  Annotation,
  END,
  START,
  StateGraph,
  interrupt,
} from "@langchain/langgraph";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHostingApp } from "./app.js";
import { readHostingConfig, type HostingConfig } from "./config.js";
import { acquireOwnerLock, OwnerLockError } from "./owner-lock.js";

const State = Annotation.Root({
  messages: Annotation({
    reducer: (left: unknown[], right: unknown[]) => left.concat(right),
    default: () => [],
  }),
  result: Annotation({
    reducer: (_left: string, right: string) => right,
    default: () => "",
  }),
  files: Annotation({
    reducer: (left: Record<string, string>, right: Record<string, string>) => ({
      ...left,
      ...right,
    }),
    default: () => ({}),
  }),
});

function createGraphs() {
  const echo = new StateGraph(State)
    .addNode("chat", async (state) => {
      const last = state.messages.at(-1) as { content?: unknown } | undefined;
      return {
        messages: [new AIMessage("echoed")],
        result: `echo:${String(last?.content ?? "")}`,
      };
    })
    .addEdge(START, "chat")
    .addEdge("chat", END)
    .compile();

  const gate = new StateGraph(State)
    .addNode("gate", async () => {
      const value = interrupt({
        actionRequests: [{ name: "confirm", args: { target: "demo" } }],
        reviewConfigs: [
          { actionName: "confirm", allowedDecisions: ["approve", "edit", "reject"] },
        ],
      });
      return {
        messages: [new AIMessage("resumed")],
        result: JSON.stringify(value),
      };
    })
    .addEdge(START, "gate")
    .addEdge("gate", END)
    .compile();

  const failing = new StateGraph(State)
    .addNode("fail", async () => {
      throw new Error("deterministic failure");
    })
    .addEdge(START, "fail")
    .addEdge("fail", END)
    .compile();

  return { echo, gate, failing };
}

interface TestServer {
  client: Client;
  config: HostingConfig;
  close(): Promise<void>;
}

function makeConfig(dataDir: string): HostingConfig {
  return readHostingConfig({
    AGENT_DATA_DIR: dataDir,
    AGENT_HOST: "127.0.0.1",
    AGENT_PORT: "2024",
  });
}

async function startServer(dataDir: string): Promise<TestServer> {
  const config = makeConfig(dataDir);
  const app = await createHostingApp({ config, graphs: createGraphs() });
  let server: ServerType | undefined;
  try {
    const port = await new Promise<number>((resolve, reject) => {
      server = serve(
        { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
        (info) => resolve(info.port),
      );
      server.once("error", reject);
    });
    const client = new Client({
      apiUrl: `http://127.0.0.1:${port}`,
      streamProtocol: "legacy",
    });
    return {
      client,
      config,
      async close() {
        await new Promise<void>((resolve) => server?.close(() => resolve()));
        await app.close();
      },
    };
  } catch (error) {
    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
    await app.close();
    throw error;
  }
}

async function collectStream(
  client: Client,
  threadId: string,
  assistantId: string,
  options: Parameters<Client["runs"]["stream"]>[2],
): Promise<Array<{ event: string; data: unknown }>> {
  const events: Array<{ event: string; data: unknown }> = [];
  for await (const chunk of client.runs.stream(
    threadId,
    assistantId,
    options,
  )) {
    events.push({ event: chunk.event, data: chunk.data });
  }
  return events;
}

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agent-hosting-test-"));
}

function valuesOf(state: { values: unknown }): Record<string, unknown> {
  return state.values as Record<string, unknown>;
}

describe("own hosting contract", () => {
  const dataDir = makeTempDir();
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer(dataDir);
  });

  afterAll(async () => {
    await server?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("serves assistant discovery used by the unchanged UI", async () => {
    const assistants = await server.client.assistants.search({
      graphId: "echo",
      limit: 100,
    });
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({
      assistant_id: "echo",
      graph_id: "echo",
      metadata: { created_by: "system" },
    });
    const assistant = await server.client.assistants.get("echo");
    expect(assistant.assistant_id).toBe("echo");
  });

  it("streams through legacy SDK events and persists state/updateState", async () => {
    const thread = await server.client.threads.create({
      metadata: { assistant_id: "echo", suite: "contract" },
    });
    const events = await collectStream(
      server.client,
      thread.thread_id,
      "echo",
      {
        input: { messages: [{ type: "human", content: "hello" }] },
        streamMode: ["values", "updates", "messages"],
      },
    );
    const names = events.map((event) => event.event);
    expect(names).toContain("values");
    expect(names).toContain("updates");
    expect(names).toContain("end");
    expect(names).not.toContain("error");

    await server.client.threads.updateState(thread.thread_id, {
      values: { files: { "a.txt": "https://example.invalid/a.txt" } },
    });
    const state = await server.client.threads.getState(thread.thread_id);
    expect(valuesOf(state).files).toEqual({
      "a.txt": "https://example.invalid/a.txt",
    });

    const found = await server.client.threads.search({
      metadata: { suite: "contract" },
      status: "idle",
      sortBy: "updated_at",
      sortOrder: "desc",
      limit: 10,
      offset: 0,
    });
    expect(found).toHaveLength(1);
    expect(found[0].thread_id).toBe(thread.thread_id);
    expect(found[0].status).toBe("idle");
    const foundValues = valuesOf(found[0]);
    expect(foundValues.result).toBe("echo:hello");
    const messages = foundValues.messages as Array<Record<string, unknown>>;
    expect(messages.at(-1)).toMatchObject({
      type: "ai",
      content: "echoed",
    });
    expect(foundValues.files).toEqual({
      "a.txt": "https://example.invalid/a.txt",
    });
  });

  it("preserves interrupted status and HITL resume payloads", async () => {
    const thread = await server.client.threads.create({
      metadata: { assistant_id: "gate", suite: "contract" },
    });
    await collectStream(server.client, thread.thread_id, "gate", {
      input: { messages: [{ type: "human", content: "gate" }] },
      streamMode: ["values", "updates"],
    });

    const interrupted = await server.client.threads.search({
      status: "interrupted",
      limit: 10,
    });
    expect(interrupted.some((item) => item.thread_id === thread.thread_id)).toBe(
      true,
    );
    const state = await server.client.threads.getState(thread.thread_id);
    expect(JSON.stringify(state.tasks)).toContain("confirm");

    const resume = {
      approved: true,
      editedAction: { target: "changed", args: { n: 42 } },
    };
    await collectStream(server.client, thread.thread_id, "gate", {
      input: null,
      command: { resume },
      streamMode: ["values", "updates"],
    });
    const resumed = await server.client.threads.getState(thread.thread_id);
    const resumedValues = valuesOf(resumed);
    expect(resumedValues.result).toContain("editedAction");
    expect(resumedValues.result).toContain("changed");
  });

  it("deletes thread metadata together with checkpoints and writes", async () => {
    const thread = await server.client.threads.create({
      metadata: { assistant_id: "echo", suite: "delete" },
    });
    await collectStream(server.client, thread.thread_id, "echo", {
      input: { messages: [{ type: "human", content: "delete me" }] },
    });
    const db = new Database(server.config.sqlitePath, { readonly: true });
    try {
      const before = db
        .prepare("SELECT COUNT(*) AS count FROM checkpoints WHERE thread_id = ?")
        .get(thread.thread_id) as { count: number };
      expect(before.count).toBeGreaterThan(0);
    } finally {
      db.close();
    }

    await server.client.threads.delete(thread.thread_id);
    const after = new Database(server.config.sqlitePath, { readonly: true });
    try {
      const checkpoints = after
        .prepare("SELECT COUNT(*) AS count FROM checkpoints WHERE thread_id = ?")
        .get(thread.thread_id) as { count: number };
      const writes = after
        .prepare("SELECT COUNT(*) AS count FROM writes WHERE thread_id = ?")
        .get(thread.thread_id) as { count: number };
      expect(checkpoints.count).toBe(0);
      expect(writes.count).toBe(0);
    } finally {
      after.close();
    }
  });

  it("refuses a second process owner for the same database", async () => {
    await expect(
      createHostingApp({
        config: makeConfig(dataDir),
        graphs: createGraphs(),
      }),
    ).rejects.toThrow(/already owned/);
  });

  it("marks a failed run as error and does not replay it", async () => {
    const thread = await server.client.threads.create({
      metadata: { assistant_id: "failing" },
    });
    const events = await collectStream(
      server.client,
      thread.thread_id,
      "failing",
      { input: { messages: [{ type: "human", content: "fail" }] } },
    );
    expect(events.some((event) => event.event === "error")).toBe(true);
    const errored = await server.client.threads.search({
      status: "error",
      limit: 10,
    });
    expect(errored.some((item) => item.thread_id === thread.thread_id)).toBe(
      true,
    );
  });
});

describe("restart persistence", () => {
  it("keeps threads and graph state after a clean restart", async () => {
    const dataDir = makeTempDir();
    let first: TestServer | undefined;
    let second: TestServer | undefined;
    try {
      first = await startServer(dataDir);
      const thread = await first.client.threads.create({
        metadata: { assistant_id: "echo", suite: "restart" },
      });
      await collectStream(first.client, thread.thread_id, "echo", {
        input: { messages: [{ type: "human", content: "persist" }] },
      });
      await first.client.threads.updateState(thread.thread_id, {
        values: { files: { "keep.txt": "yes" } },
      });
      await first.close();
      first = undefined;

      second = await startServer(dataDir);
      const state = await second.client.threads.getState(thread.thread_id);
      expect(valuesOf(state).files).toEqual({ "keep.txt": "yes" });
      const found = await second.client.threads.search({
        metadata: { suite: "restart" },
        limit: 10,
      });
      expect(found).toHaveLength(1);
      expect(found[0].thread_id).toBe(thread.thread_id);
      expect(valuesOf(found[0]).result).toBe("echo:persist");
    } finally {
      await second?.close();
      await first?.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("owner lock", () => {
  it("replaces a stale lock from a previous process incarnation with the same PID", () => {
    const dataDir = makeTempDir();
    const lockPath = path.join(dataDir, "agent.sqlite.lock");
    const now = Date.now();
    try {
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          token: randomUUID(),
          startedAt: new Date(now - 60_000).toISOString(),
          processStartedAtMs: now - 120_000,
        }),
        "utf8",
      );

      const lock = acquireOwnerLock(lockPath);
      try {
        const current = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
          pid: number;
          processStartedAtMs?: number;
        };
        expect(current.pid).toBe(process.pid);
        expect(current.processStartedAtMs).toBeGreaterThan(now - 120_000);
        expect(current.processStartedAtMs).toBeLessThanOrEqual(Date.now());
      } finally {
        lock.release();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("replaces a legacy same-PID lock without a process start marker", () => {
    const dataDir = makeTempDir();
    const lockPath = path.join(dataDir, "agent.sqlite.lock");
    try {
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          token: randomUUID(),
          startedAt: new Date(Date.now() - 60_000).toISOString(),
        }),
        "utf8",
      );

      const lock = acquireOwnerLock(lockPath);
      lock.release();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("blocks when the lock points at a real live foreign PID", async () => {
    const dataDir = makeTempDir();
    const lockPath = path.join(dataDir, "agent.sqlite.lock");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    try {
      if (!child.pid) throw new Error("Could not spawn a child process");
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: child.pid,
          token: randomUUID(),
          startedAt: new Date().toISOString(),
        }),
        "utf8",
      );

      expect(() => acquireOwnerLock(lockPath)).toThrow(OwnerLockError);
      expect(() => acquireOwnerLock(lockPath)).toThrow(/already owned/);
    } finally {
      child.kill("SIGKILL");
      if (child.exitCode === null) {
        await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("acquires and releases a lock normally", () => {
    const dataDir = makeTempDir();
    const lockPath = path.join(dataDir, "agent.sqlite.lock");
    try {
      const first = acquireOwnerLock(lockPath);
      expect(() => acquireOwnerLock(lockPath)).toThrow(/already owned/);
      first.release();
      expect(fs.existsSync(lockPath)).toBe(false);

      const second = acquireOwnerLock(lockPath);
      second.release();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
