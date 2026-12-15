import { z } from "zod";

/**
 * Shared identifiers for chat attachment references.
 *
 * The chat UI appends a `[[CHAT_ATTACHMENTS]]...[[/CHAT_ATTACHMENTS]]` text
 * block to the human message. The block is plain text, so it is parsed from
 * message content and never from `additional_kwargs`.
 */
export const ATTACHMENT_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ATTACHMENT_PATH_PATTERN =
  /^\/api\/files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_ATTACHMENT_BLOCK_CHARS = 64 * 1024;

const SUPPORTED_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
] as const;

export const ChatAttachmentKindSchema = z.enum([
  "image",
  "audio",
  "pdf",
  "document",
  "text",
]);
export const ChatAttachmentMimeTypeSchema = z.enum(SUPPORTED_MIME_TYPES);

export const ChatAttachmentSchema = z
  .object({
    id: z.string().regex(ATTACHMENT_UUID_PATTERN, "Attachment id must be a UUID."),
    kind: ChatAttachmentKindSchema,
    filename: z.string().min(1).max(255),
    mimeType: ChatAttachmentMimeTypeSchema,
    size: z.number().int().nonnegative(),
    url: z
      .string()
      .regex(ATTACHMENT_PATH_PATTERN, "Attachment url must be /api/files/<uuid>."),
    fetchUrl: z.string().url(),
    createdAt: z.string().datetime({ offset: true }),
  })
  .superRefine((attachment, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(attachment.fetchUrl);
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["fetchUrl"],
        message: "fetchUrl must be an absolute URL.",
      });
      return;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      ctx.addIssue({
        code: "custom",
        path: ["fetchUrl"],
        message: "fetchUrl must use http or https.",
      });
    }

    if (parsed.pathname !== attachment.url) {
      ctx.addIssue({
        code: "custom",
        path: ["fetchUrl"],
        message: "fetchUrl path must match url.",
      });
    }
  });

const ChatAttachmentsPayloadSchema = z.object({
  attachments: z.array(ChatAttachmentSchema).min(1),
  hint: z.string().max(2000).optional(),
});

export const ChatAttachmentsBlockSchema = ChatAttachmentsPayloadSchema.extend({
  attachments: z
    .array(ChatAttachmentSchema)
    .min(1)
    .max(MAX_ATTACHMENTS_PER_MESSAGE),
});

export type ChatAttachment = z.infer<typeof ChatAttachmentSchema>;
export type ChatAttachmentKind = z.infer<typeof ChatAttachmentKindSchema>;
export type ChatAttachmentsBlock = z.infer<typeof ChatAttachmentsBlockSchema>;

export interface ChatAttachmentReference {
  id?: string;
  url?: string;
  kind?: ChatAttachmentKind;
}

function collectText(content: unknown): string[] {
  if (typeof content === "string") {
    return [content];
  }

  if (!Array.isArray(content)) {
    return [];
  }

  const texts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      texts.push(block);
      continue;
    }

    if (block && typeof block === "object") {
      const record = block as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") {
        texts.push(record.text);
      }
    }
  }

  return texts;
}

/**
 * Parse every `[[CHAT_ATTACHMENTS]]` block in a message content value.
 *
 * Malformed or oversized blocks are ignored instead of thrown, because the
 * block is untrusted input produced by the chat UI. The caller still resolves
 * URLs through the attachment allowlist.
 */
export function extractChatAttachments(content: unknown): ChatAttachment[] {
  const attachments: ChatAttachment[] = [];
  const pattern = /\[\[CHAT_ATTACHMENTS\]\]([\s\S]*?)\[\[\/CHAT_ATTACHMENTS\]\]/g;

  for (const text of collectText(content)) {
    for (const match of text.matchAll(pattern)) {
      const payload = match[1];
      if (!payload || payload.length > MAX_ATTACHMENT_BLOCK_CHARS) {
        console.warn(
          `[chat-attachments] Ignored an oversized or empty attachment block (${payload?.length ?? 0} chars).`,
        );
        continue;
      }

      let json: unknown;
      try {
        json = JSON.parse(payload);
      } catch {
        console.warn("[chat-attachments] Ignored an attachment block with invalid JSON.");
        continue;
      }

      const parsed = ChatAttachmentsPayloadSchema.safeParse(json);
      if (!parsed.success) {
        console.warn("[chat-attachments] Ignored an attachment block that failed schema validation.");
        continue;
      }

      for (const attachment of parsed.data.attachments) {
        if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
          console.warn(
            `[chat-attachments] Ignored attachments beyond the ${MAX_ATTACHMENTS_PER_MESSAGE}-attachment limit.`,
          );
          return attachments;
        }
        attachments.push(attachment);
      }
    }
  }

  return attachments;
}

function attachmentPath(attachment: ChatAttachment): string {
  try {
    return new URL(attachment.fetchUrl).pathname;
  } catch {
    return attachment.url;
  }
}

function referencePath(value: string): string | null {
  try {
    return new URL(value, "http://attachment.local").pathname;
  } catch {
    return null;
  }
}

/**
 * Find an attachment by id and/or URL in the conversation history, starting
 * from the newest message. Only message content is inspected.
 */
export function findChatAttachment(
  messages: unknown,
  reference: ChatAttachmentReference,
): ChatAttachment | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }

  const desiredPath = reference.url ? referencePath(reference.url) : null;
  if (reference.url && !desiredPath) {
    return undefined;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== "object") {
      continue;
    }

    const content = (message as { content?: unknown }).content;
    for (const attachment of extractChatAttachments(content)) {
      if (reference.kind && attachment.kind !== reference.kind) {
        continue;
      }
      if (reference.id && attachment.id.toLowerCase() !== reference.id.toLowerCase()) {
        continue;
      }
      if (desiredPath && attachmentPath(attachment) !== desiredPath) {
        continue;
      }
      return attachment;
    }
  }

  return undefined;
}
