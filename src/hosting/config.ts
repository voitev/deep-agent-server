import path from "node:path";

export class HostingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostingConfigError";
  }
}

export interface HostingConfig {
  host: string;
  port: number;
  dataDir: string;
  sqlitePath: string;
  lockPath: string;
  corsOrigins: string[];
  defaultGraphId: string;
}

const DEFAULT_CORS_ORIGINS = [
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5173",
];

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 2024;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HostingConfigError(
      `AGENT_PORT must be an integer between 1 and 65535, got "${raw}".`,
    );
  }
  return port;
}

function parseOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return DEFAULT_CORS_ORIGINS;
  const origins = raw
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (origins.length === 0) {
    throw new HostingConfigError("AGENT_CORS_ORIGINS must not be empty.");
  }
  return origins;
}

export function readHostingConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): HostingConfig {
  const storage = env.AGENT_STORAGE?.trim() || "sqlite";
  if (storage !== "sqlite") {
    throw new HostingConfigError(
      `Unsupported AGENT_STORAGE "${storage}". The MVP supports only "sqlite".`,
    );
  }

  const dataDir = path.resolve(cwd, env.AGENT_DATA_DIR?.trim() || ".agent_data");
  const sqlitePath = env.AGENT_SQLITE_PATH?.trim()
    ? path.resolve(cwd, env.AGENT_SQLITE_PATH.trim())
    : path.join(dataDir, "agent.sqlite");

  return {
    host: env.AGENT_HOST?.trim() || "127.0.0.1",
    port: parsePort(env.AGENT_PORT),
    dataDir,
    sqlitePath,
    lockPath: `${sqlitePath}.lock`,
    corsOrigins: parseOrigins(env.AGENT_CORS_ORIGINS),
    defaultGraphId: env.AGENT_GRAPH_ID?.trim() || "agent",
  };
}
