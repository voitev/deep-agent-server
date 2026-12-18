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
  environment values are read at agent startup, so restart `npm run dev` and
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
Environment values are read at startup, so restart `npm run dev` after changing
them. JSONL resolves relative paths from the agent working directory, creates
the parent directory lazily and never rotates or truncates the file; `.data/`
is gitignored. On serverless/LangSmith deployments the local filesystem is
ephemeral, so use console logs or an external sink there. Sink errors are logged
and never fail or delay the run. The checkpoint stores only correlation ids and
counters (`telemetryState`), never prompts, tool arguments or previews.

Secret-like values (API keys, Authorization/Bearer, cookies, service tokens,
query secrets, data URIs/base64) are redacted before writing in every mode, and
the redaction count is stored in `redactions`. `full` is explicit opt-in only
and may still contain sensitive user content even after redaction; use it only
for temporary debugging.

See [Run telemetry: how to use it](../../docs/run-telemetry.md) for JSONL
examples, `tail`/`jq` recipes, record fields, event types, logical-run/segment
semantics and partial-record behavior.

## Setup

Requirements: Node.js 24+.

```bash
npm install
cp .env.example .env
# set OPENROUTER_API_KEY
# set FETCH_FILE_ALLOWED_ORIGINS for attachments
# set VISION_MODEL for images and AUDIO_TRANSCRIPTION_MODEL for audio
# set AGENT_FILE_SERVICE_TOKEN to the same value as in the paired chat app's env
# (apps/web/.env.local in the ai-file-agent-starter monorepo)
# optional: set AGENT_MODEL_PROFILE to select a named profile (e.g. "example")
# optional: set RUN_TELEMETRY_JSONL_PATH=./.data/run-logs.jsonl for JSONL logs
```

The browser calls this server directly, so `langgraph.json`
(`http.cors.allow_origins`) must list the chat UI origin. The default
includes `http://localhost:3000` and `http://127.0.0.1:3000`; add any
other host or port you use and restart `npm run dev`.

## Commands

```bash
npm run dev        # start LangGraph Dev
npm run typecheck  # tsc --noEmit
npm test           # vitest run
```

Attachment, model-profile and telemetry settings are read at startup (some
attachment composition roots read env when imported); restart `npm run dev`
after changing `.env`. See `.env.example` for the full environment variable
list.

## Project layout

```text
src/
  agent.ts                 # general-purpose graph
  agent.test.ts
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
