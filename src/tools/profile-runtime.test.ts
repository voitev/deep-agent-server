import { describe, expect, it, vi } from "vitest";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

import {
  createProfileRuntimeResolver,
  readProfileIdFromRuntime,
} from "../composition.js";
import { createFetchAudioTool } from "./fetch_audio.tool.js";
import { createFetchImageTool } from "./fetch_image.tool.js";
import type { AttachmentReader, DownloadOptions } from "./ports.js";

const FETCH_URL =
  "http://127.0.0.1:3000/api/files/0d0f9a3c-6a2f-4a5c-9d1e-2b8f3c7e5a10";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const WEBM_BYTES = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

function createFakeReader(buffer: Buffer, contentType: string) {
  const reader: AttachmentReader = {
    resolve: (input) => new URL(input, FETCH_URL),
    download: vi.fn(async (_url: URL, options: DownloadOptions) => {
      options.validateContentType?.(contentType);
      options.validate(buffer, contentType);
      return { buffer, contentType };
    }),
  };
  return reader;
}

describe("profile-aware tool runtime forwarding", () => {
  it("passes the tool runtime with persisted profileId to vision model resolution", async () => {
    const resolveProfileRuntime = createProfileRuntimeResolver({
      OPENROUTER_API_KEY: "test-key",
    });
    const invokeModel = vi.fn().mockResolvedValue({ content: "A tiny image." });
    const seenProfiles: Array<string | undefined> = [];

    const tool = createFetchImageTool({
      attachments: createFakeReader(PNG, "image/png"),
      getVisionModel: (runtime) => {
        const profileId = readProfileIdFromRuntime(runtime);
        seenProfiles.push(profileId);
        const resolved = resolveProfileRuntime(profileId);
        expect(resolved.profile.id).toBe("example");
        return { invoke: invokeModel } as unknown as BaseChatModel;
      },
    });

    const result = await tool.invoke(
      { fetchUrl: FETCH_URL },
      { state: { profileId: "example", messages: [] } } as never,
    );

    expect(result).toBe("A tiny image.");
    expect(seenProfiles).toEqual(["example"]);
    expect(invokeModel).toHaveBeenCalledTimes(1);
  });

  it("passes the tool runtime with persisted profileId to transcription", async () => {
    const resolveProfileRuntime = createProfileRuntimeResolver({
      OPENROUTER_API_KEY: "test-key",
    });
    const transcribe = vi.fn(async () => ({
      text: "hello",
      model: "qwen/qwen3-asr-1.7b",
    }));
    let seenProfile: string | undefined;

    const tool = createFetchAudioTool({
      attachments: createFakeReader(WEBM_BYTES, "audio/webm"),
      transcribe: async (input, runtime) => {
        seenProfile = readProfileIdFromRuntime(runtime);
        const resolved = resolveProfileRuntime(seenProfile);
        expect(resolved.profile.id).toBe("example");
        return (await transcribe()) as {
          text: string;
          model: string;
        };
      },
    });

    const result = await tool.invoke(
      { fetchUrl: FETCH_URL },
      { state: { profileId: "example", messages: [] } } as never,
    );

    expect(result).toMatchObject({ ok: true, kind: "audio", text: "hello" });
    expect(seenProfile).toBe("example");
  });
});
