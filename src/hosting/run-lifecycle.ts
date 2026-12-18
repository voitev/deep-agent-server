import type { SqliteHostingRepository } from "./repository.js";

export type HostingFetch = (request: Request) => Promise<Response> | Response;

interface RunTarget {
  threadId: string;
  runId: string;
}

function parseRunTarget(response: Response): RunTarget | undefined {
  const location = response.headers.get("content-location");
  if (!location) return undefined;
  const match = /^\/threads\/([^/]+)\/runs\/([^/]+)$/.exec(location);
  if (!match) return undefined;
  return { threadId: match[1], runId: match[2] };
}

function isStreamingRunRequest(request: Request): boolean {
  if (request.method !== "POST") return false;
  const pathname = new URL(request.url).pathname;
  return (
    pathname === "/runs/stream" ||
    /^\/threads\/[^/]+\/runs\/stream$/.test(pathname)
  );
}

/**
 * The embed server executes runs in-process and keeps their queue state in
 * memory. This wrapper is the single place where the HTTP lifecycle is
 * projected into persistent thread/run metadata. It deliberately does not
 * implement replay or a job queue.
 */
export function withRunLifecycle(
  fetchImpl: HostingFetch,
  repository: SqliteHostingRepository,
): HostingFetch {
  return async (request: Request): Promise<Response> => {
    if (!isStreamingRunRequest(request)) return fetchImpl(request);

    const response = await fetchImpl(request);
    if (!response.ok || !response.body) return response;

    const target = parseRunTarget(response);
    if (!target) return response;

    try {
      repository.startRun(target.runId, target.threadId);
    } catch (error) {
      console.error("Failed to persist run start", error);
      return response;
    }

    let failed = false;
    let settled = false;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let tail = "";

    const settle = (isError: boolean) => {
      if (settled) return;
      settled = true;
      try {
        repository.finishRun(
          target.runId,
          target.threadId,
          isError ? "error" : "success",
        );
      } catch (error) {
        console.error("Failed to persist run finish", error);
      }
    };

    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            settle(failed);
            controller.close();
            return;
          }
          if (value) {
            tail = (tail + decoder.decode(value, { stream: true })).slice(-8192);
            if (
              /(?:^|\n)event: error\r?\n/.test(tail) ||
              /(?:^|\n)event: end\r?\ndata: [^\n]*"status"\s*:\s*"error"/.test(tail)
            ) {
              failed = true;
            }
            controller.enqueue(value);
          }
        } catch (error) {
          settle(true);
          controller.error(error);
        }
      },
      async cancel(reason) {
        settle(true);
        try {
          await reader.cancel(reason);
        } catch {
          // The stream is already closing.
        }
      },
    });

    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
