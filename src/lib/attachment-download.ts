import { ATTACHMENT_PATH_PATTERN } from "../tools/chat-attachments.js";
import { AttachmentError } from "../tools/ports.js";
import type {
  AttachmentErrorCode,
  DownloadOptions,
  DownloadedAttachment,
} from "../tools/ports.js";

export { AttachmentError };
export type { AttachmentErrorCode, DownloadedAttachment };
export type DownloadAttachmentOptions = DownloadOptions;

export function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }

  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * `localhost`, `127.0.0.1` and `::1` describe the same machine, so they are
 * treated as one host during origin comparison. Without this, a UI opened at
 * `http://localhost:3000` cannot be reached when the allowlist uses
 * `http://127.0.0.1:3000`, and vice versa.
 */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const LOOPBACK_HOSTNAME = "loopback";

type OriginKey = {
  protocol: string;
  hostname: string;
  port: string;
};

function toOriginKey(url: URL): OriginKey {
  const hostname = url.hostname.toLowerCase();

  return {
    protocol: url.protocol,
    hostname: LOOPBACK_HOSTNAMES.has(hostname) ? LOOPBACK_HOSTNAME : hostname,
    // The URL API normalizes default ports (80, 443) to an empty string.
    port: url.port,
  };
}

function sameOrigin(left: URL, right: URL): boolean {
  const leftKey = toOriginKey(left);
  const rightKey = toOriginKey(right);

  return (
    leftKey.protocol === rightKey.protocol &&
    leftKey.hostname === rightKey.hostname &&
    leftKey.port === rightKey.port
  );
}

export function parseAllowedOrigins(raw: string | undefined): URL[] {
  if (!raw) {
    throw new AttachmentError(
      "URL_NOT_ALLOWED",
      "FETCH_FILE_ALLOWED_ORIGINS is not configured.",
    );
  }

  const origins: URL[] = [];
  const seen = new Set<string>();

  for (const value of raw.split(",").map((entry) => entry.trim())) {
    if (!value) {
      continue;
    }

    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new AttachmentError(
        "URL_NOT_ALLOWED",
        `Invalid origin in FETCH_FILE_ALLOWED_ORIGINS: ${value}`,
      );
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AttachmentError(
        "URL_NOT_ALLOWED",
        `Invalid origin in FETCH_FILE_ALLOWED_ORIGINS: ${value}`,
      );
    }

    const key = JSON.stringify(toOriginKey(parsed));
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    origins.push(parsed);
  }

  if (origins.length === 0) {
    throw new AttachmentError(
      "URL_NOT_ALLOWED",
      "FETCH_FILE_ALLOWED_ORIGINS does not contain any origins.",
    );
  }

  return origins;
}

function getAllowedOrigins(): URL[] {
  return parseAllowedOrigins(process.env.FETCH_FILE_ALLOWED_ORIGINS);
}

function rejectAttachmentUrl(
  target: URL,
  reason: string,
  allowedOrigins: URL[],
  toolName: string,
): never {
  // Log only origin and path so credentials, queries, and hashes never leak.
  const allowed = allowedOrigins.map((origin) => origin.origin).join(", ");
  console.warn(
    `[${toolName}] Rejected attachment URL (${reason}): ` +
      `${target.origin}${target.pathname} [allowed origins: ${allowed}]`,
  );

  throw new AttachmentError("URL_NOT_ALLOWED", "Attachment URL is not allowed.");
}

export function resolveAttachmentUrlWithOrigins(
  input: string,
  toolName: string,
  allowedOrigins: URL[],
): URL {
  if (allowedOrigins.length === 0) {
    throw new AttachmentError(
      "URL_NOT_ALLOWED",
      "FETCH_FILE_ALLOWED_ORIGINS is not configured.",
    );
  }

  let target: URL;
  try {
    target = new URL(input, allowedOrigins[0]);
  } catch {
    throw new AttachmentError("INVALID_URL", "Attachment URL is not allowed.");
  }

  if (!allowedOrigins.some((origin) => sameOrigin(origin, target))) {
    rejectAttachmentUrl(target, "origin is not allowlisted", allowedOrigins, toolName);
  }

  if (target.username || target.password) {
    rejectAttachmentUrl(target, "credentials are not allowed", allowedOrigins, toolName);
  }

  if (target.search || target.hash) {
    rejectAttachmentUrl(target, "query or hash is not allowed", allowedOrigins, toolName);
  }

  if (!ATTACHMENT_PATH_PATTERN.test(target.pathname)) {
    rejectAttachmentUrl(target, "path is not /api/files/<uuid>", allowedOrigins, toolName);
  }

  return target;
}

/**
 * Backwards-compatible wrapper that reads the allowlist from the environment.
 * Portable tools should receive an AttachmentReader instead of calling this
 * function directly.
 */
export function resolveAttachmentUrl(input: string, toolName: string): URL {
  return resolveAttachmentUrlWithOrigins(
    input,
    toolName,
    getAllowedOrigins(),
  );
}

async function readBodyWithLimit(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer> {
  if (!response.body) {
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > maxBytes) {
      throw new AttachmentError("TOO_LARGE", "Attachment is too large.");
    }
    return Buffer.from(arrayBuffer);
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }

      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AttachmentError("TOO_LARGE", "Attachment is too large.");
      }

      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof AttachmentError) {
      throw error;
    }
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new AttachmentError(
        "TIMEOUT",
        `Attachment download timed out after ${timeoutMs} ms.`,
      );
    }
    throw new AttachmentError("DOWNLOAD_FAILED", "Attachment could not be downloaded.");
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

/**
 * Optional shared secret for the chat app's `/api/files` route. It is only sent
 * to allowlisted origins, because the request URL is resolved against the
 * allowlist before `downloadAttachment` is called.
 */
function getServiceTokenHeader(): Record<string, string> {
  const token = process.env.AGENT_FILE_SERVICE_TOKEN?.trim();
  return token ? { "x-agent-service-token": token } : {};
}

export async function downloadAttachment(
  url: URL,
  options: DownloadAttachmentOptions,
): Promise<DownloadedAttachment> {
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: {
        Accept: options.accept,
        ...getServiceTokenHeader(),
      },
    });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new AttachmentError(
        "TIMEOUT",
        `Attachment download timed out after ${options.timeoutMs} ms.`,
      );
    }
    throw new AttachmentError("DOWNLOAD_FAILED", "Attachment could not be downloaded.");
  }

  if (!response.ok) {
    throw new AttachmentError(
      response.status === 404 ? "NOT_FOUND" : "DOWNLOAD_FAILED",
      response.status === 404
        ? "Attachment not found."
        : `Attachment could not be downloaded (${response.status}).`,
    );
  }

  const contentType = (response.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  options.validateContentType?.(contentType);

  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
    throw new AttachmentError("TOO_LARGE", "Attachment is too large.");
  }

  const buffer = await readBodyWithLimit(
    response,
    options.maxBytes,
    options.timeoutMs,
  );

  options.validate(buffer, contentType);

  return { buffer, contentType };
}
