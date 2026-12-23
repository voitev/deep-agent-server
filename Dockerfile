FROM node:24-bookworm-slim AS builder

# pnpm is pinned explicitly (do not rely on corepack); node-gyp is a fallback
# if better-sqlite3 has no prebuilt binary for the current Node ABI.
RUN npm install -g --allow-scripts=pnpm pnpm@12.23.0 node-gyp \
  && apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# pnpm-workspace.yaml carries allowBuilds for better-sqlite3.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.build.json ./
RUN pnpm install --frozen-lockfile

COPY src ./src
RUN pnpm build && pnpm prune --prod

FROM node:24-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production \
  AGENT_HOST=0.0.0.0 \
  AGENT_PORT=2024 \
  AGENT_DATA_DIR=/data \
  AGENT_STORAGE=sqlite

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json ./package.json

RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 2024

# bookworm-slim has no curl/wget; fetch() does not reject on HTTP errors,
# so check res.ok explicitly.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:2024/assistants/agent').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/server.js"]
