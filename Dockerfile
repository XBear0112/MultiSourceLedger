# Multi-stage build for MultiSourceLedger offline SQLite + Web PWA runtime
# Uses Node 24 built-in `node:sqlite` (zero native C++ addons, zero runtime node_modules)

FROM node:24-slim AS builder

WORKDIR /app

# Copy manifests first to maximize Docker layer cache
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/package.json
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json

RUN npm ci

# Copy application sources and build both Web PWA assets and standalone Node server bundle
COPY packages/ packages/
COPY apps/ apps/
COPY scripts/ scripts/

RUN npm run build && npm run build:local

FROM node:24-slim AS runner

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    SQLITE_PATH=/data/ledger.db \
    STATIC_DIR=/app/web-dist \
    MIGRATION_SQL_PATH=/app/migrations/0001_init.sql \
    ENVIRONMENT=docker

RUN mkdir -p /data && chown -R node:node /data /app

COPY --from=builder --chown=node:node /app/dist/local-server.mjs /app/local-server.mjs
COPY --from=builder --chown=node:node /app/dist/migrations/0001_init.sql /app/migrations/0001_init.sql
COPY --from=builder --chown=node:node /app/apps/web/dist /app/web-dist

USER node

EXPOSE 8787

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "/app/local-server.mjs"]
