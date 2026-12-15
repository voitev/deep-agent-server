import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AttachmentError,
  downloadAttachment,
  resolveAttachmentUrl,
  type DownloadAttachmentOptions,
} from "./attachment-download.js";

const UUID = "0d0f9a3c-6a2f-4a5c-9d1e-2b8f3c7e5a10";
const ALLOWED_ORIGIN = "http://127.0.0.1:3000";

function options(
  overrides: Partial<DownloadAttachmentOptions> = {},
): DownloadAttachmentOptions {
  return {
    toolName: "test-tool",
    accept: "audio/webm",
    maxBytes: 10,
    timeoutMs: 1_000,
    validate: () => undefined,
    ...overrides,
  };
}

describe("resolveAttachmentUrl", () => {
  beforeEach(() => {
    vi.stubEnv("FETCH_FILE_ALLOWED_ORIGINS", ALLOWED_ORIGIN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("accepts an absolute URL on an allowlisted origin", () => {
    const resolved = resolveAttachmentUrl(
      `${ALLOWED_ORIGIN}/api/files/${UUID}`,
      "test-tool",
    );

    expect(resolved.pathname).toBe(`/api/files/${UUID}`);
  });

  it("accepts a relative URL against the first allowed origin", () => {
    const resolved = resolveAttachmentUrl(`/api/files/${UUID}`, "test-tool");

    expect(resolved.origin).toBe(ALLOWED_ORIGIN);
  });

  it("treats localhost and 127.0.0.1 as the same host", () => {
    const resolved = resolveAttachmentUrl(
      `http://localhost:3000/api/files/${UUID}`,
      "test-tool",
    );

    expect(resolved.origin).toBe("http://localhost:3000");
  });

  it("rejects a foreign origin", async () => {
    await expect(
      Promise.resolve().then(() =>
        resolveAttachmentUrl(`http://evil.example/api/files/${UUID}`, "test-tool"),
      ),
    ).rejects.toMatchObject({ code: "URL_NOT_ALLOWED" });
  });

  it("rejects query strings and hashes", async () => {
    await expect(
      Promise.resolve().then(() =>
        resolveAttachmentUrl(
          `${ALLOWED_ORIGIN}/api/files/${UUID}?x=1`,
          "test-tool",
        ),
      ),
    ).rejects.toMatchObject({ code: "URL_NOT_ALLOWED" });
    await expect(
      Promise.resolve().then(() =>
        resolveAttachmentUrl(
          `${ALLOWED_ORIGIN}/api/files/${UUID}#x`,
          "test-tool",
        ),
      ),
    ).rejects.toMatchObject({ code: "URL_NOT_ALLOWED" });
  });

  it("rejects credentials", async () => {
    await expect(
      Promise.resolve().then(() =>
        resolveAttachmentUrl(
          `http://user:pass@127.0.0.1:3000/api/files/${UUID}`,
          "test-tool",
        ),
      ),
    ).rejects.toMatchObject({ code: "URL_NOT_ALLOWED" });
  });

  it("rejects paths that are not /api/files/<uuid>", async () => {
    await expect(
      Promise.resolve().then(() =>
        resolveAttachmentUrl(`${ALLOWED_ORIGIN}/api/other/${UUID}`, "test-tool"),
      ),
    ).rejects.toMatchObject({ code: "URL_NOT_ALLOWED" });
  });

  it("rejects invalid URLs", async () => {
    await expect(
      Promise.resolve().then(() =>
        resolveAttachmentUrl("http://[", "test-tool"),
      ),
    ).rejects.toMatchObject({ code: "INVALID_URL" });
  });

  it("rejects a missing or empty allowlist", async () => {
    vi.stubEnv("FETCH_FILE_ALLOWED_ORIGINS", "");

    await expect(
      Promise.resolve().then(() =>
        resolveAttachmentUrl(`${ALLOWED_ORIGIN}/api/files/${UUID}`, "test-tool"),
      ),
    ).rejects.toMatchObject({ code: "URL_NOT_ALLOWED" });
  });

  it("rejects an invalid allowlist entry", async () => {
    vi.stubEnv("FETCH_FILE_ALLOWED_ORIGINS", "not-a-url");

    await expect(
      Promise.resolve().then(() =>
        resolveAttachmentUrl(`${ALLOWED_ORIGIN}/api/files/${UUID}`, "test-tool"),
      ),
    ).rejects.toMatchObject({ code: "URL_NOT_ALLOWED" });
  });
});

describe("downloadAttachment", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fetchMock.mockReset();
  });

  it("downloads a body and calls the validators", async () => {
    const validate = vi.fn();
    const validateContentType = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(Buffer.from([1, 2, 3]), {
        status: 200,
        headers: {
          "content-type": "audio/webm",
          "content-length": "3",
        },
      }),
    );

    const result = await downloadAttachment(
      new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
      options({ validate, validateContentType }),
    );

    expect(result.buffer).toEqual(Buffer.from([1, 2, 3]));
    expect(result.contentType).toBe("audio/webm");
    expect(validateContentType).toHaveBeenCalledWith("audio/webm");
    expect(validate).toHaveBeenCalledWith(Buffer.from([1, 2, 3]), "audio/webm");
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it("maps 404 to NOT_FOUND", async () => {
    fetchMock.mockResolvedValue(new Response("missing", { status: 404 }));

    await expect(
      downloadAttachment(
        new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
        options(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("maps other non-ok statuses to DOWNLOAD_FAILED", async () => {
    fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));

    await expect(
      downloadAttachment(
        new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
        options(),
      ),
    ).rejects.toMatchObject({ code: "DOWNLOAD_FAILED" });
  });

  it("rejects an oversized Content-Length before reading", async () => {
    fetchMock.mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: { "content-length": "11" },
      }),
    );

    await expect(
      downloadAttachment(
        new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
        options({ maxBytes: 10 }),
      ),
    ).rejects.toMatchObject({ code: "TOO_LARGE" });
  });

  it("rejects an oversized streamed body", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5, 6]));
        controller.close();
      },
    });

    fetchMock.mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "audio/webm" },
      }),
    );

    await expect(
      downloadAttachment(
        new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
        options({ maxBytes: 5 }),
      ),
    ).rejects.toMatchObject({ code: "TOO_LARGE" });
  });

  it("maps a fetch timeout to TIMEOUT", async () => {
    const timeoutError = new Error("timeout");
    timeoutError.name = "TimeoutError";
    fetchMock.mockRejectedValue(timeoutError);

    await expect(
      downloadAttachment(
        new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
        options(),
      ),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("maps a body-read timeout to TIMEOUT", async () => {
    const abortError = new Error("aborted");
    abortError.name = "AbortError";
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(abortError);
      },
    });

    fetchMock.mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "audio/webm" },
      }),
    );

    await expect(
      downloadAttachment(
        new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
        options(),
      ),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("maps a network failure to DOWNLOAD_FAILED", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    await expect(
      downloadAttachment(
        new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
        options(),
      ),
    ).rejects.toMatchObject({ code: "DOWNLOAD_FAILED" });
  });

  it("propagates validator failures", async () => {
    fetchMock.mockResolvedValue(
      new Response(Buffer.from([1]), {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );

    await expect(
      downloadAttachment(
        new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
        options({
          validate: () => {
            throw new AttachmentError("UNSUPPORTED_CONTENT_TYPE", "bad type");
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CONTENT_TYPE" });
  });

  it("sends the service token header when AGENT_FILE_SERVICE_TOKEN is set", async () => {
    vi.stubEnv("AGENT_FILE_SERVICE_TOKEN", "shared-secret");
    fetchMock.mockResolvedValue(
      new Response(Buffer.from([1]), {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );

    await downloadAttachment(
      new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
      options(),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: "audio/webm",
          "x-agent-service-token": "shared-secret",
        }),
      }),
    );
  });

  it("omits the service token header when AGENT_FILE_SERVICE_TOKEN is unset", async () => {
    vi.stubEnv("AGENT_FILE_SERVICE_TOKEN", "");
    fetchMock.mockResolvedValue(
      new Response(Buffer.from([1]), {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );

    await downloadAttachment(
      new URL(`${ALLOWED_ORIGIN}/api/files/${UUID}`),
      options(),
    );

    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<
      string,
      string
    >;
    expect(headers).toEqual({ Accept: "audio/webm" });
  });
});
