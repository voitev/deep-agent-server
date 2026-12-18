import type { ServerType } from "@hono/node-server";

function installShutdownHandlers(
  server: ServerType,
  closeApp: () => Promise<void>,
): void {
  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`Received ${signal}; shutting down agent server.`);
    const forceExit = setTimeout(() => {
      console.error("Graceful shutdown timed out.");
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    server.close(() => {
      clearTimeout(forceExit);
      closeApp()
        .then(() => process.exit(0))
        .catch((error) => {
          console.error("Failed to close hosting storage", error);
          process.exit(1);
        });
    });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

async function main(): Promise<void> {
  const { config: loadEnv } = await import("dotenv");
  loadEnv();

  const [{ readHostingConfig }, { createHostingApp }, { serve }, { agent }] =
    await Promise.all([
      import("./hosting/config.js"),
      import("./hosting/app.js"),
      import("@hono/node-server"),
      import("./agent.js"),
    ]);

  const config = readHostingConfig(process.env);
  const app = await createHostingApp({
    config,
    graphs: { [config.defaultGraphId]: agent },
  });

  let resolveListening: ((port: number) => void) | undefined;
  let rejectListening: ((error: Error) => void) | undefined;
  const listening = new Promise<number>((resolve, reject) => {
    resolveListening = resolve;
    rejectListening = reject;
  });

  const server = serve(
    {
      fetch: app.fetch,
      hostname: config.host,
      port: config.port,
    },
    (info) => resolveListening?.(info.port),
  );
  server.once("error", (error) => rejectListening?.(error));

  try {
    const port = await listening;
    console.log(`Agent server listening on http://${config.host}:${port}`);
    console.log(
      `SQLite state: ${config.sqlitePath} (storage=${process.env.AGENT_STORAGE?.trim() || "sqlite"})`,
    );
  } catch (error) {
    server.close();
    await app.close();
    throw error;
  }

  installShutdownHandlers(server, () => app.close());
}

void main().catch((error: unknown) => {
  console.error("Failed to start agent server", error);
  process.exit(1);
});
