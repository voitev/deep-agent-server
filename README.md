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

| Graph id | Source | Purpose |
| --- | --- | --- |
| `agent` | `src/agent.ts` | General-purpose chat agent with image, audio, PDF, DOCX and text attachment tools. |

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

- The `default` profile is built from `AGENT_MODEL`, `STRUCTURED_MODEL`,
  `VISION_MODEL` and `AUDIO_TRANSCRIPTION_MODEL` (vision/transcription are
  optional and fail lazily when their tool is called).
- Named profiles (for example `example`) use fixed model ids and cover all
  roles: `agent`, `structured`, `vision`, `transcription`.
- Selection precedence for a new thread: explicit `requestedProfile` →
  `AGENT_MODEL_PROFILE` → `default`.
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

There is no profile picker in the web UI in v1. Invalid or unknown profile ids
fail with a `ModelProfileError` (the message lists available profiles) instead
of silently falling back.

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

Attachment settings are read when their composition roots are imported;
restart `npm run dev` after changing `.env`. See `.env.example` for the full
environment variable list.

## Project layout

```text
src/
  agent.ts                 # general-purpose graph
  agent.test.ts
  composition.ts           # provider/profile composition root, runtime resolvers
  lib/                     # attachment download
  middleware/              # per-thread model profile middleware
  models/                  # registry schema, builtin profiles, resolution, state
  models/models.ts         # legacy model exports (kept for back-compat/tests)
  providers/               # OpenRouter adapter behind the provider port
  services/                # OpenRouter transcription + PDF/DOCX text extraction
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
plans/                     # historical implementation plans
```
