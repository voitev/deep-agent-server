# Deep Agent Server (general chat agent)

TypeScript backend for a general-purpose DeepAgents/LangGraph chat agent with
chat-attachment tools.

This repository is a release export of `apps/agent` from the
[`ai-file-agent-starter`](https://github.com/voitev/ai-file-agent-starter)
monorepo, where development happens. The paired chat UI is `apps/web` in the
same monorepo and is exported to
[`voitev/deep-agents-ui`](https://github.com/voitev/deep-agents-ui).

The backend was split from a combined server; the vocabulary image generator
now lives in the separate `vocabulary-image-agent` repository. The two servers
are not run at the same time, so both use the same default LangGraph port
sequentially.

## Graph

`langgraph.json` exposes one graph:

| Graph id | Source         | Purpose                                                                            |
| -------- | -------------- | ---------------------------------------------------------------------------------- |
| `agent`  | `src/agent.ts` | General-purpose chat agent with image, audio, PDF, DOCX and text attachment tools. |

## Building your own agent

This backend is a reusable starter host: the full `deepagents` API is available
in `src/agent.ts` on top of shared model profiles, run telemetry, attachment
tools, SQLite hosting and Docker packaging. To customize the prompt, tools,
middleware, subagents, backend or HITL — or to start a new agent — follow
[Authoring your own agent](https://github.com/voitev/ai-file-agent-starter/blob/main/docs/agent-authoring.md)
(source: `docs/agent-authoring.md` in the starter monorepo).

## Attachments

The paired chat UI ([`voitev/deep-agents-ui`](https://github.com/voitev/deep-agents-ui),
source in `apps/web` of the starter monorepo) may append a
`[[CHAT_ATTACHMENTS]]` reference to the human message.
The agent exposes:

- `fetch_image` for `kind: "image"` attachments (vision model; JPEG, PNG, WebP,
  GIF and AVIF input — GIF/AVIF are converted to JPEG before inference);
- `fetch_audio` for `kind: "audio"` attachments (OpenRouter transcription;
  WebM, OGG, MP4/M4A, MP3 and WAV);
- `fetch_pdf` for `kind: "pdf"` attachments (text extraction with Unpdf,
  page-range confirmation for large documents);
- `fetch_docx` for `kind: "document"` attachments (text extraction with
  mammoth; headings/paragraphs as plain text, tables flattened to cell text,
  truncation marker);
- `fetch_text` for `kind: "text"` attachments (`.txt`, `.md`, `.csv`, `.json`;
  strict UTF-8, truncation marker).

All attachment tools share the same security rules: only origins listed in
`FETCH_FILE_ALLOWED_ORIGINS` and paths `/api/files/<uuid>` are allowed;
downloads use `redirect: "error"`, size/time limits and format validation
(magic bytes, or strict UTF-8 for text); expected failures are returned as
tool results so the graph can continue. When `AGENT_FILE_SERVICE_TOKEN` is set,
downloads also send the `x-agent-service-token` header so the chat app can
serve files without a user session (the header only goes to allowlisted
origins).

> **Duplicated code:** the `fetch_image` chain (`src/tools/fetch_image*`,
> `src/tools/ports.ts`, `src/tools/attachment-reader.ts`,
> `src/tools/chat-attachments.ts`, `src/lib/attachment-download.ts`) also
> exists in the `vocabulary-image-agent` repository. Security fixes to the
> attachment download/allowlist logic must be applied to **both** copies.

## Tool architecture

Attachment tools follow a factory + ports + composition root pattern:

- `src/tools/ports.ts` defines `AttachmentReader`, `VisionModelFactory`,
  `Transcriber`, `PdfExtractor`, `DocxExtractor` and shared
  error/result contracts.
- `src/tools/fetch_*.tool.ts` are portable factories: they never read
  `process.env` and never import models or storage adapters.
- `src/tools/fetch_*.ts` are composition roots: they read environment
  settings, inject models/adapters, and export the tool instances used by
  the graph.
- `src/tools/attachment-reader.ts` is the HTTP attachment adapter
  (allowlist validation plus download).
- `src/services/` holds the OpenRouter transcription, Unpdf PDF extraction
  and mammoth DOCX extraction adapters.

## Model profiles

Models are resolved through a registry (`src/models/`) and composition root
(`src/composition.ts`) with a per-provider adapter (`src/providers/`):

- The `default` profile is built from `AGENT_MODEL` (fallback
  `deepseek/deepseek-v4.1-flash-1017`), `STRUCTURED_MODEL` (fallback
  `openai/gpt-oss-20b`), `VISION_MODEL` and `AUDIO_TRANSCRIPTION_MODEL`
  (vision/transcription are optional and fail lazily when their tool is
  called).
- Named profiles (for example `example`) use fixed model ids and cover all
  roles: `agent`/`vision` = `deepseek/deepseek-v4.1-flash-1017`,
  `structured` = `openai/gpt-oss-20b`, `transcription` =
  `qwen/qwen3-asr-1.7b` (the current graph uses the `agent` role for chat).
- Selection precedence for a new thread: explicit `requestedProfile` →
  `AGENT_MODEL_PROFILE` → `default`. Model env vars affect only `default`;
  environment values are read at agent startup, so restart `pnpm dev` and
  create a new thread to switch profiles. Existing threads keep their profile.
- The middleware (`src/middleware/model-profile.ts`) persists `profileId` and
  resolved model ids in the thread state and swaps the chat model per model
  call. Changing profile mid-thread is rejected; resume and follow-up
  questions keep the persisted profile.
- `fetch_image` and `fetch_audio` composition roots read the persisted
  `profileId` from the tool runtime state, so vision and transcription follow
  the thread profile as well. The portable `*.tool.ts` factories receive the
  runtime as an optional dependency argument and never read env.

API clients pass `requestedProfile` on the first run via `context` (preferred)
or `config.configurable`:

```ts
await client.runs.stream(threadId, "agent", {
  input: { messages: [{ role: "user", content: "Hello" }] },
  context: { requestedProfile: "example" },
});
```

For `useStream`/`stream.submit`, use
`await stream.submit(input, { context: { requestedProfile: "example" } })`;
`config: { configurable: { requestedProfile: "example" } }` is accepted as a
fallback. The web UI can also offer a picker when
`NEXT_PUBLIC_AGENT_MODEL_PROFILES` is set: it sends `requestedProfile` only on
the first message of a new thread and locks the choice afterwards. Invalid or
unknown profile ids fail with a `ModelProfileError` (the message lists available
profiles) instead of silently falling back; changing profile in an existing
thread is rejected.

## Run telemetry

`src/middleware/telemetry.ts` collects one structured record per run segment
(`src/telemetry/`). A new user question starts a new `runId`; HITL resume adds
the next segment to the same `runId`. Records are written by sinks:

| Variable                      | Default   | Purpose                                                                                                                     |
| ----------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------- |
| `RUN_TELEMETRY_SINK`          | `console` | `console`, `jsonl`, `both`, or `off`                                                                                        |
| `RUN_TELEMETRY_JSONL_PATH`    | unset     | Opt-in append-only JSONL file path; setting only this enables `both`                                                        |
| `RUN_TELEMETRY_CONTENT_MODE`  | `preview` | `metadata`, `preview` (truncated/redacted), or `full` (explicit opt-in, redacted; may still contain sensitive user content) |
| `RUN_TELEMETRY_PREVIEW_LIMIT` | `400`     | Max characters per preview content string                                                                                   |

The default console sink prints one JSON line per segment; `RUN_TELEMETRY_SINK=off`
disables telemetry middleware entirely. Setting only
`RUN_TELEMETRY_JSONL_PATH` enables both console and JSONL. `jsonl` and `both`
require the path; invalid values fail at startup with `TelemetryConfigError`.
Environment values are read at startup, so restart `pnpm dev` after changing
them. JSONL resolves relative paths from the agent working directory, creates
the parent directory lazily and never rotates or truncates the file; `.data/`
is gitignored. On serverless or temporary container filesystems the local
filesystem is ephemeral, so use console logs or an external sink there. The own
Node server (`pnpm start`) writes the same sink output. Sink errors are logged
and never fail or delay the run. The checkpoint stores only correlation ids and
counters (`telemetryState`), never prompts, tool arguments or previews.

Secret-like values (API keys, Authorization/Bearer, cookies, service tokens,
query secrets, data URIs/base64) are redacted before writing in every mode, and
the redaction count is stored in `redactions`. `full` is explicit opt-in only
and may still contain sensitive user content even after redaction; use it only
for temporary debugging.

See [Run telemetry: how to use it](https://github.com/voitev/ai-file-agent-starter/blob/main/docs/run-telemetry.md) for JSONL
examples, `tail`/`jq` recipes, record fields, event types, logical-run/segment
semantics and partial-record behavior.

## Setup

Requirements: Node.js 24+ and pnpm 12.23.0 (pinned via `packageManager`; this
replaces the previous npm prerequisite for this repository).

```bash
pnpm install --frozen-lockfile
cp .env.example .env
# set OPENROUTER_API_KEY
# set FETCH_FILE_ALLOWED_ORIGINS for attachments
# set VISION_MODEL for images and AUDIO_TRANSCRIPTION_MODEL for audio
# set AGENT_FILE_SERVICE_TOKEN to the same value as in the paired chat app's env
# (apps/web/.env.local in the ai-file-agent-starter monorepo)
# optional: set AGENT_MODEL_PROFILE to select a named profile (e.g. "example")
# optional: set RUN_TELEMETRY_JSONL_PATH=./.data/run-logs.jsonl for JSONL logs
pnpm build      # compile src to dist; required before pnpm start
```

With `pnpm dev` the browser calls LangGraph Dev directly, so `langgraph.json`
(`http.cors.allow_origins`) must list the chat UI origin. The default
includes `http://localhost:3000` and `http://127.0.0.1:3000`; add any
other host or port you use and restart `pnpm dev`. The own Node server
below uses `AGENT_CORS_ORIGINS` for the same purpose.

## Commands

```bash
pnpm dev        # start LangGraph Dev
pnpm build      # compile src to dist (required before pnpm start)
pnpm start      # start the own Node server with SQLite state
pnpm typecheck  # tsc --noEmit
pnpm test       # vitest run
```

## Own Node server (SQLite MVP)

`pnpm start` is the default way to run the agent. It runs the graph in this
repository's Node process without LangSmith or LangGraph Agent Server, using
the official experimental `createEmbedServer` with the official SQLite
checkpointer. The database stores thread metadata, run status and graph
checkpoints in one file; `apps/web` keeps using the same SDK protocol.

The step-by-step usage, deployment boundary, backup/reset and troubleshooting
guide is [docs/agent-hosting.md](https://github.com/voitev/ai-file-agent-starter/blob/main/docs/agent-hosting.md).

| Variable             | Default       | Purpose                                                        |
| -------------------- | ------------- | -------------------------------------------------------------- |
| `AGENT_HOST`         | `127.0.0.1`   | Listen address; keep loopback unless a proxy fronts the server |
| `AGENT_PORT`         | `2024`        | Listen port                                                    |
| `AGENT_STORAGE`      | `sqlite`      | Storage backend; only `sqlite` is supported in the MVP         |
| `AGENT_DATA_DIR`     | `.agent_data` | Directory for the SQLite file                                  |
| `AGENT_SQLITE_PATH`  | unset         | Optional explicit database path (overrides the data directory)|
| `AGENT_CORS_ORIGINS` | local UI      | Comma-separated browser origins allowed to call the server     |
| `AGENT_GRAPH_ID`     | `agent`       | Graph id exposed by the server                                 |

The data directory is gitignored. Stop the process before deleting or copying
the database. A lock file gives a database exactly one owning process; another
start against the same path fails with the owning PID. A stale lock from a
crashed process is replaced on the next start.

Operational limits of this MVP:

- runs execute inside the HTTP process and are not replayed after a restart;
  active and pending runs become errors, and interrupted threads remain
  resumable through their checkpoint;
- there is no shared queue or multi-worker support; do not scale this backend
  horizontally with SQLite;
- the endpoint has no built-in authentication. It is loopback-only by default
  and must sit behind a proxy/private network before being exposed;
- `AGENT_DATA_DIR` must be a mounted writable path when containerized.
  PostgreSQL and a shared queue are not implemented yet.

## Container/Docker deployment

`Dockerfile`, `.dockerignore` and `compose.yaml` in this directory package the
same `dist/server.js` entrypoint for Docker Desktop (Windows, Linux engine).
The step-by-step [Docker runbook](https://github.com/voitev/ai-file-agent-starter/blob/main/docs/docker-runbook.md)
covers setup, stopping/removing the container, and switching back to local mode.
Build a multi-stage `node:24-bookworm-slim` image with pinned pnpm 12.23.0
(`better-sqlite3` and `sharp` work under glibc), then run from the root
repository or this directory:

```bash
cp .env.docker.example .env.docker   # fill in OPENROUTER_API_KEY and AGENT_FILE_SERVICE_TOKEN
docker compose -f compose.yaml up -d --build
docker compose -f compose.yaml logs -f
docker compose -f compose.yaml down  # keeps the agent-data volume
```

From the starter monorepo root use `npm run docker:agent:up`,
`npm run docker:agent:logs`, `npm run docker:agent:down`.

Container configuration and hardening:

- `env_file: .env.docker` supplies secrets (`OPENROUTER_API_KEY`,
  `AGENT_FILE_SERVICE_TOKEN`), `AGENT_CORS_ORIGINS` (browser origins) and
  `FETCH_FILE_ALLOWED_ORIGINS=http://host.docker.internal:3000` (match
  `NEXT_PUBLIC_APP_ORIGIN` in the paired chat app).
- compose `environment` forces `AGENT_HOST=0.0.0.0`, `AGENT_PORT=2024`,
  `AGENT_DATA_DIR=/data`, `NODE_ENV=production`; the port is published only
  on `127.0.0.1:2024`.
- named volume `agent-data` mounts `/data` for `agent.sqlite` (and its `.lock`,
  `-wal`/`-shm` files). `read_only: true`, `tmpfs: ["/tmp"]`,
  `cap_drop: ["ALL"]`, `no-new-privileges:true`, `pids_limit: 256`,
  `mem_limit: 2g`, `user: "1000:1000"`, `restart: unless-stopped`.
- `HEALTHCHECK` calls `GET /assistants/agent` with `node -e "fetch(...)"`.
- The owner-lock stores the process start timestamp, so a killed container's
  stale lock is not mistaken for a live owner when PID 1 is reused.
- If JSONL telemetry is enabled, `RUN_TELEMETRY_JSONL_PATH` must be under
  `/data` (e.g. `/data/run-logs.jsonl`), since the root filesystem is read-only.

The container isolates the process from the host; it is not a sandbox for
model-driven tool execution. Authentication and TLS must be provided by a
reverse proxy before remote exposure; the agent endpoint has no built-in auth.
See [docs/agent-hosting.md](https://github.com/voitev/ai-file-agent-starter/blob/main/docs/agent-hosting.md)
for the web-side setup and troubleshooting.

Supported protocol surface used by the chat UI: assistant lookup, thread
create/get/update state/delete/search with status and metadata filters,
streaming runs with legacy SSE, HITL resume and run cancel. Full Agent Server
parity is not provided: assistant creation/versioning, the store, crons,
webhooks, MCP, A2A and durable run replay are unsupported. Assistant discovery
is read-only from the configured graph registry.

Attachment, model-profile and telemetry settings are read at startup (some
attachment composition roots read env when imported); restart the agent after
changing `.env` (`pnpm start` by default, or `pnpm dev` in the LangGraph
Dev alternative). See `.env.example` for the full environment variable list.

## Project layout

```text
src/
  agent.ts                 # general-purpose graph
  agent.test.ts
  server.ts                # own Node server entrypoint (`pnpm start`)
  hosting/                 # embed server composition, SQLite repository, lock, tests
  composition.ts           # provider/profile composition root, runtime resolvers
  lib/                     # attachment download
  middleware/              # model-profile and run-telemetry middleware
  models/                  # registry schema, builtin profiles, resolution, state
  models/models.ts         # legacy model exports (kept for back-compat/tests)
  providers/               # OpenRouter adapter behind the provider port
  services/                # OpenRouter transcription + PDF/DOCX text extraction
  telemetry/               # schema v1, collector, sinks, redaction, config, state
  tools/
    ports.ts               # portable tool contracts
    attachment-reader.ts   # HTTP attachment adapter
    chat-attachments.ts    # pure [[CHAT_ATTACHMENTS]] parser
    audio-format.ts, docx-format.ts, page-range.ts, pdf-format.ts, text-format.ts
    fetch_image.tool.ts + fetch_image.ts   # portable factory + composition root
    fetch_audio.tool.ts + fetch_audio.ts
    fetch_pdf.tool.ts + fetch_pdf.ts
    fetch_docx.tool.ts + fetch_docx.ts
    fetch_text.tool.ts + fetch_text.ts
langgraph.json             # graph registry (agent only)
```
