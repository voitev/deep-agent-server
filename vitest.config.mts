import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    restoreMocks: true,
    // The first test in a file pays for a cold dynamic import (models.test.ts
    // imports the OpenRouter client chain). With one worker per file across 17
    // files, the default 5 s timeout is not enough on a cold, loaded machine.
    testTimeout: 30_000,
  },
});
