import { describe, expect, it } from "vitest";

import {
  extractChatAttachments,
  findChatAttachment,
  MAX_ATTACHMENT_BLOCK_CHARS,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type ChatAttachment,
} from "./chat-attachments.js";

const BASE_ID = "0d0f9a3c-6a2f-4a5c-9d1e-2b8f3c7e5a10";

function makeAttachment(overrides: Partial<ChatAttachment> = {}): ChatAttachment {
  const id = overrides.id ?? BASE_ID;
  return {
    id,
    kind: "audio",
    filename: "voice-message.webm",
    mimeType: "audio/webm",
    size: 184320,
    url: `/api/files/${id}`,
    fetchUrl: `http://127.0.0.1:3000/api/files/${id}`,
    createdAt: "2026-12-01T13:00:00.000Z",
    ...overrides,
  };
}

function block(attachments: ChatAttachment[], hint = "Use fetch_audio."): string {
  return `[[CHAT_ATTACHMENTS]]${JSON.stringify({ attachments, hint })}[[/CHAT_ATTACHMENTS]]`;
}

function makePdfAttachment(
  overrides: Partial<ChatAttachment> = {},
): ChatAttachment {
  const id = overrides.id ?? BASE_ID;
  return makeAttachment({
    id,
    kind: "pdf",
    filename: "report.pdf",
    mimeType: "application/pdf",
    size: 482133,
    url: `/api/files/${id}`,
    fetchUrl: `http://127.0.0.1:3000/api/files/${id}`,
    ...overrides,
  });
}

function makeDocxAttachment(
  overrides: Partial<ChatAttachment> = {},
): ChatAttachment {
  const id = overrides.id ?? BASE_ID;
  return makeAttachment({
    id,
    kind: "document",
    filename: "report.docx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    size: 482133,
    url: `/api/files/${id}`,
    fetchUrl: `http://127.0.0.1:3000/api/files/${id}`,
    ...overrides,
  });
}

function makeTextAttachment(
  overrides: Partial<ChatAttachment> = {},
): ChatAttachment {
  const id = overrides.id ?? BASE_ID;
  return makeAttachment({
    id,
    kind: "text",
    filename: "notes.txt",
    mimeType: "text/plain",
    size: 4821,
    url: `/api/files/${id}`,
    fetchUrl: `http://127.0.0.1:3000/api/files/${id}`,
    ...overrides,
  });
}

function messageWithContent(content: unknown, additionalKwargs: unknown = {}) {
  return { content, additional_kwargs: additionalKwargs };
}

describe("extractChatAttachments", () => {
  it("parses a reference block from string content", () => {
    const attachment = makeAttachment();
    const attachments = extractChatAttachments(`What did I say? ${block([attachment])}`);

    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      id: attachment.id,
      kind: "audio",
      mimeType: "audio/webm",
    });
  });

  it("parses a PDF reference block", () => {
    const attachment = makePdfAttachment();
    const attachments = extractChatAttachments(block([attachment], "Use fetch_pdf."));

    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      id: attachment.id,
      kind: "pdf",
      mimeType: "application/pdf",
    });
  });

  it("parses a DOCX reference block", () => {
    const attachment = makeDocxAttachment();
    const attachments = extractChatAttachments(block([attachment], "Use fetch_docx."));

    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      id: attachment.id,
      kind: "document",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      filename: "report.docx",
    });
  });

  it("parses a plain-text reference block", () => {
    const attachment = makeTextAttachment();
    const attachments = extractChatAttachments(block([attachment], "Use fetch_text."));

    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      id: attachment.id,
      kind: "text",
      mimeType: "text/plain",
      filename: "notes.txt",
    });
  });

  it("accepts every MIME type added in stage 2", () => {
    const cases = [
      { kind: "image", mimeType: "image/gif", filename: "anim.gif" },
      { kind: "image", mimeType: "image/avif", filename: "photo.avif" },
      { kind: "audio", mimeType: "audio/mpeg", filename: "voice.mp3" },
      { kind: "audio", mimeType: "audio/wav", filename: "voice.wav" },
      { kind: "text", mimeType: "text/markdown", filename: "readme.md" },
      { kind: "text", mimeType: "text/csv", filename: "data.csv" },
      { kind: "text", mimeType: "application/json", filename: "data.json" },
    ] as const;

    for (const sample of cases) {
      const attachment = makeAttachment({ ...sample });
      const attachments = extractChatAttachments(block([attachment]));

      expect(attachments).toHaveLength(1);
      expect(attachments[0]).toMatchObject({
        mimeType: sample.mimeType,
        filename: sample.filename,
      });
    }
  });

  it("parses mixed text and PDF blocks", () => {
    const text = makeTextAttachment({
      id: "55555555-5555-4555-8555-555555555555",
    });
    const pdf = makePdfAttachment({
      id: "44444444-4444-4444-8444-444444444444",
    });

    const attachments = extractChatAttachments(block([text, pdf]));

    expect(attachments.map((attachment) => attachment.kind)).toEqual([
      "text",
      "pdf",
    ]);
  });

  it("parses mixed image, audio and PDF blocks", () => {
    const audio = makeAttachment();
    const pdf = makePdfAttachment({
      id: "44444444-4444-4444-8444-444444444444",
    });

    const attachments = extractChatAttachments(block([audio, pdf]));

    expect(attachments.map((attachment) => attachment.kind)).toEqual([
      "audio",
      "pdf",
    ]);
  });

  it("parses a reference block from text content blocks", () => {
    const attachment = makeAttachment();
    const attachments = extractChatAttachments([
      { type: "text", text: "What did I say?" },
      { type: "text", text: block([attachment]) },
    ]);

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.id).toBe(attachment.id);
  });

  it("ignores malformed JSON", () => {
    expect(
      extractChatAttachments("[[CHAT_ATTACHMENTS]]not-json[[/CHAT_ATTACHMENTS]]"),
    ).toEqual([]);
  });

  it("ignores oversized blocks", () => {
    const payload = "x".repeat(MAX_ATTACHMENT_BLOCK_CHARS + 1);
    expect(
      extractChatAttachments(
        `[[CHAT_ATTACHMENTS]]${payload}[[/CHAT_ATTACHMENTS]]`,
      ),
    ).toEqual([]);
  });

  it("caps the number of parsed attachments", () => {
    const attachments = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, index) =>
      makeAttachment({
        id: `00000000-0000-4000-8000-00000000000${index}`,
      }),
    );

    expect(extractChatAttachments(block(attachments))).toHaveLength(
      MAX_ATTACHMENTS_PER_MESSAGE,
    );
  });

  it("rejects a fetchUrl that does not match the relative url", () => {
    const otherId = "11111111-1111-4111-8111-111111111111";
    const attachment = makeAttachment({
      fetchUrl: `http://127.0.0.1:3000/api/files/${otherId}`,
    });

    expect(extractChatAttachments(block([attachment]))).toEqual([]);
  });

  it("rejects non-http fetchUrl values", () => {
    const attachment = makeAttachment({
      fetchUrl: `file:///api/files/${BASE_ID}`,
    });

    expect(extractChatAttachments(block([attachment]))).toEqual([]);
  });
});

describe("findChatAttachment", () => {
  it("finds an attachment by id in the newest messages first", () => {
    const older = makeAttachment({
      id: "22222222-2222-4222-8222-222222222222",
      filename: "older.webm",
    });
    const newer = makeAttachment();
    const messages = [
      messageWithContent(block([older])),
      messageWithContent(block([newer])),
    ];

    expect(findChatAttachment(messages, { id: newer.id })).toMatchObject({
      filename: "voice-message.webm",
    });
  });

  it("finds an attachment by absolute or relative URL", () => {
    const attachment = makeAttachment();
    const messages = [messageWithContent(block([attachment]))];

    expect(
      findChatAttachment(messages, { url: attachment.fetchUrl }),
    ).toMatchObject({ id: attachment.id });
    expect(findChatAttachment(messages, { url: attachment.url })).toMatchObject({
      id: attachment.id,
    });
  });

  it("applies the kind filter", () => {
    const attachment = makeAttachment({ kind: "audio" });
    const messages = [messageWithContent(block([attachment]))];

    expect(findChatAttachment(messages, { id: attachment.id, kind: "image" })).toBeUndefined();
  });

  it("finds a PDF attachment by kind", () => {
    const attachment = makePdfAttachment();
    const messages = [messageWithContent(block([attachment], "Use fetch_pdf."))];

    expect(
      findChatAttachment(messages, { id: attachment.id, kind: "pdf" }),
    ).toMatchObject({ filename: "report.pdf", mimeType: "application/pdf" });
  });

  it("finds a text attachment by kind", () => {
    const attachment = makeTextAttachment();
    const messages = [messageWithContent(block([attachment], "Use fetch_text."))];

    expect(
      findChatAttachment(messages, { id: attachment.id, kind: "text" }),
    ).toMatchObject({ filename: "notes.txt", mimeType: "text/plain" });
  });

  it("does not read additional_kwargs", () => {
    const attachment = makeAttachment();
    const messages = [
      messageWithContent("", { attachments: [attachment] }),
    ];

    expect(findChatAttachment(messages, { id: attachment.id })).toBeUndefined();
  });

  it("returns undefined when an id is not present", () => {
    const messages = [messageWithContent(block([makeAttachment()]))];

    expect(
      findChatAttachment(messages, {
        id: "33333333-3333-4333-8333-333333333333",
      }),
    ).toBeUndefined();
  });
});
