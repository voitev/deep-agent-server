import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

describe("agent graph", () => {
  beforeAll(() => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.stubEnv("AUDIO_TRANSCRIPTION_MODEL", "test/model");
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("registers the image, audio, PDF, DOCX and text attachment tools", async () => {
    const { agent } = await import("./agent.js");
    const tools = agent.options.tools as ReadonlyArray<{ name: string }>;

    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "fetch_audio",
        "fetch_docx",
        "fetch_image",
        "fetch_pdf",
        "fetch_text",
      ]),
    );
  }, 20_000);
});
