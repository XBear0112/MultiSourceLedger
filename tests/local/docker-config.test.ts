import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

describe("Docker & offline self-hosting configuration contracts", () => {
  it("Dockerfile uses node:24-slim multi-stage build with non-root user, volume, and healthcheck", () => {
    const dockerfile = readFileSync(resolve(ROOT, "Dockerfile"), "utf8");

    expect(dockerfile).toContain("FROM node:24-slim AS builder");
    expect(dockerfile).toContain("FROM node:24-slim AS runner");
    expect(dockerfile).toContain("RUN npm run build && npm run build:local");
    expect(dockerfile).toContain("SQLITE_PATH=/data/ledger.db");
    expect(dockerfile).toContain("STATIC_DIR=/app/web-dist");
    expect(dockerfile).toContain("MIGRATION_SQL_PATH=/app/migrations/0001_init.sql");
    expect(dockerfile).toContain("COPY --from=builder --chown=node:node /app/dist/local-server.mjs /app/local-server.mjs");
    expect(dockerfile).toContain("COPY --from=builder --chown=node:node /app/dist/migrations/0001_init.sql /app/migrations/0001_init.sql");
    expect(dockerfile).toContain("COPY --from=builder --chown=node:node /app/apps/web/dist /app/web-dist");
    expect(dockerfile).toContain("USER node");
    expect(dockerfile).toContain('VOLUME ["/data"]');
    expect(dockerfile).toContain("HEALTHCHECK");
    expect(dockerfile).toContain("/api/health");
    expect(dockerfile).toContain('CMD ["node", "/app/local-server.mjs"]');

    // Runtime stage must NOT copy node_modules
    const runnerStage = dockerfile.split("AS runner")[1] ?? "";
    expect(runnerStage).not.toContain("node_modules");
  });

  it("docker-compose.yml mounts persistent /data volume and requires WEB_ADMIN_PASSWORD", () => {
    const compose = readFileSync(resolve(ROOT, "docker-compose.yml"), "utf8");

    expect(compose).toContain("dockerfile: Dockerfile");
    expect(compose).toContain(":8787");
    expect(compose).toContain('SQLITE_PATH: "/data/ledger.db"');
    expect(compose).toContain("WEB_ADMIN_PASSWORD:");
    expect(compose).toContain("MAX_BODY_BYTES:");
    expect(compose).toContain("ENVIRONMENT:");
    expect(compose).toContain("ledger_data:/data");
  });

  it(".dockerignore blocks secrets, databases, and private financial statements from build context", () => {
    const dockerignore = readFileSync(resolve(ROOT, ".dockerignore"), "utf8");

    for (const required of [".dev.vars", ".env", "wrangler.local.jsonc", "node_modules/", "*.db", "spikes/"]) {
      expect(dockerignore).toContain(required);
    }
  });

  it(".env.example documents offline variables without real credentials", () => {
    const envExample = readFileSync(resolve(ROOT, ".env.example"), "utf8");

    expect(envExample).toContain("HOST=127.0.0.1");
    expect(envExample).toContain("PORT=8787");
    expect(envExample).toContain("SQLITE_PATH=./data/ledger.db");
    expect(envExample).toContain("WEB_ADMIN_PASSWORD=");
    expect(envExample).toContain("API_TOKEN=");
    expect(envExample).not.toMatch(/msl_[a-f0-9]{16,}/i);
  });
});
