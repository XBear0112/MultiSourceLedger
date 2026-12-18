import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseLocalServerConfig,
  resolveStaticFile,
  startLocalServer,
  type LocalServerHandle,
} from "../../scripts/local-server/server.ts";

const MIGRATION_SQL_PATH = resolve(process.cwd(), "apps/api/migrations/0001_init.sql");

function extractSessionCookie(setCookieHeader: string | null): string {
  if (!setCookieHeader) {
    throw new Error("Expected Set-Cookie header");
  }
  const match = setCookieHeader.match(/ledger_session=[^;]+/);
  if (!match) {
    throw new Error(`ledger_session cookie missing in: ${setCookieHeader}`);
  }
  return match[0];
}

describe("local SQLite server config and static file resolution", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  it("parses defaults and validates port / maxBodyBytes boundaries", () => {
    const baseDir = resolve(process.cwd());
    const cfg = parseLocalServerConfig({}, { baseDir });
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.port).toBe(8787);
    expect(cfg.env.ENVIRONMENT).toBe("local");
    expect(cfg.trustProxy).toBe(false);
    expect(cfg.sqlitePath).toBe(resolve(baseDir, "data/ledger.db"));

    expect(() => parseLocalServerConfig({ PORT: "not-a-port" }, { baseDir })).toThrow(/Invalid PORT/);
    expect(() => parseLocalServerConfig({ PORT: "70000" }, { baseDir })).toThrow(/Invalid PORT/);
    expect(() => parseLocalServerConfig({ MAX_BODY_BYTES: "128" }, { baseDir })).toThrow(
      /Invalid MAX_BODY_BYTES/,
    );
  });

  it("serves static files, applies SPA fallback, and rejects path traversal", () => {
    const root = mkdtempSync(join(tmpdir(), "msl-static-"));
    tempDirs.push(root);
    const staticDir = join(root, "dist");
    mkdirSync(join(staticDir, "assets"), { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>MSL</title>");
    writeFileSync(join(staticDir, "assets/app.js"), "console.log('ok');");
    writeFileSync(join(root, "secret.txt"), "top-secret");

    const rootRes = resolveStaticFile(staticDir, "/");
    expect(rootRes.kind).toBe("file");
    if (rootRes.kind === "file") {
      expect(rootRes.contentType).toBe("text/html; charset=utf-8");
      expect(rootRes.cacheControl).toBe("no-cache");
    }

    const assetRes = resolveStaticFile(staticDir, "/assets/app.js");
    expect(assetRes.kind).toBe("file");
    if (assetRes.kind === "file") {
      expect(assetRes.contentType).toBe("application/javascript; charset=utf-8");
      expect(assetRes.cacheControl).toContain("immutable");
    }

    // SPA route without extension falls back to index.html
    const spaRes = resolveStaticFile(staticDir, "/inbox/review");
    expect(spaRes.kind).toBe("file");
    if (spaRes.kind === "file") {
      expect(spaRes.filePath).toBe(resolve(staticDir, "index.html"));
    }

    // Normalized Cache-Control: /assets/../index.html must NOT inherit assets/* immutable caching
    const sneakyIndex = resolveStaticFile(staticDir, "/assets/../index.html");
    expect(sneakyIndex.kind).toBe("file");
    if (sneakyIndex.kind === "file") {
      expect(sneakyIndex.filePath).toBe(resolve(staticDir, "index.html"));
      expect(sneakyIndex.cacheControl).toBe("no-cache");
    }

    // Missing file with extension returns 404 (not index.html)
    expect(resolveStaticFile(staticDir, "/assets/missing.js")).toEqual({ kind: "not_found" });

    // Path traversal & invalid encoding blocked
    expect(resolveStaticFile(staticDir, "/../secret.txt")).toEqual({ kind: "bad_request" });
    expect(resolveStaticFile(staticDir, "/%2e%2e/secret.txt")).toEqual({ kind: "bad_request" });
    expect(resolveStaticFile(staticDir, "/assets\\app.js")).toEqual({ kind: "bad_request" });
    expect(resolveStaticFile(staticDir, "/%E0%A4%A")).toEqual({ kind: "bad_request" });
  });
});

describe("local SQLite server end-to-end runtime and restart persistence", () => {
  const handles: LocalServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      const handle = handles.pop();
      if (handle) {
        await handle.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  it("initializes SQLite on disk, handles auth/ingest/static/SPA, and preserves data across restarts", async () => {
    const root = mkdtempSync(join(tmpdir(), "msl-local-e2e-"));
    tempDirs.push(root);
    const staticDir = join(root, "web-dist");
    const sqlitePath = join(root, "nested", "ledger.db");

    mkdirSync(join(staticDir, "assets"), { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>MSL-PWA</body></html>");
    writeFileSync(join(staticDir, "assets/chunk.js"), "export const ok = 1;");
    writeFileSync(join(root, "outside.txt"), "do-not-leak");

    const baseConfig = {
      host: "127.0.0.1",
      port: 0,
      sqlitePath,
      migrationSqlPath: MIGRATION_SQL_PATH,
      staticDir,
      maxBodyBytes: 4096,
      env: {
        API_TOKEN: "local-test-webhook-token",
        WEB_ADMIN_PASSWORD: "local-test-password",
        ENVIRONMENT: "local-test",
      },
    };

    // 1. First boot
    const server1 = await startLocalServer(baseConfig);
    handles.push(server1);
    expect(existsSync(sqlitePath)).toBe(true);

    // Health check
    const healthRes = await fetch(`${server1.url}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      dbConfigured: boolean;
      environment: string;
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.dbConfigured).toBe(true);
    expect(healthJson.environment).toBe("local-test");

    // Static assets + SPA fallback + method & traversal guards
    const indexRes = await fetch(`${server1.url}/`);
    expect(indexRes.status).toBe(200);
    expect(await indexRes.text()).toContain("MSL-PWA");

    const spaRes = await fetch(`${server1.url}/transactions`);
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("MSL-PWA");

    const assetRes = await fetch(`${server1.url}/assets/chunk.js`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("cache-control")).toContain("immutable");

    const missingAssetRes = await fetch(`${server1.url}/assets/missing.js`);
    expect(missingAssetRes.status).toBe(404);

    const postStaticRes = await fetch(`${server1.url}/`, { method: "POST" });
    expect(postStaticRes.status).toBe(405);

    const traversalRes = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: server1.port,
          path: "/%2e%2e/outside.txt",
          method: "GET",
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolveReq({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("error", rejectReq);
      req.end();
    });
    expect(traversalRes.status).toBe(400);
    expect(traversalRes.body).not.toContain("do-not-leak");

    // Non-origin-form request targets (protocol-relative / absolute-form) rejected with 400
    const sendRawRequest = (rawPath: string) =>
      new Promise<{ status: number; setCookie: string | undefined }>((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: server1.port,
            path: rawPath,
            method: "GET",
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              const sc = res.headers["set-cookie"];
              resolveReq({
                status: res.statusCode ?? 0,
                setCookie: Array.isArray(sc) ? sc.join("; ") : sc,
              });
            });
          },
        );
        req.on("error", rejectReq);
        req.end();
      });

    const protoRelRes = await sendRawRequest("//evil.example/api/health");
    expect(protoRelRes.status).toBe(400);
    const absFormRes = await sendRawRequest("https://evil.example/api/health");
    expect(absFormRes.status).toBe(400);

    // Login -> HttpOnly cookie (no Secure on plain http)
    const loginRes = await fetch(`${server1.url}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "local-test-password" }),
    });
    expect(loginRes.status).toBe(200);
    const rawSetCookie = loginRes.headers.get("set-cookie");
    expect(rawSetCookie).toContain("HttpOnly");
    expect(rawSetCookie).not.toContain("Secure");
    const sessionCookie = extractSessionCookie(rawSetCookie);

    // Webhook ingest (structured)
    const ingestRes = await fetch(`${server1.url}/api/ingest/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer local-test-webhook-token",
      },
      body: JSON.stringify({
        mode: "structured",
        sourceType: "ios_shortcut_manual",
        occurredAt: "2026-12-18T12:00:00+08:00",
        amount: "42.50",
        direction: "out",
        txType: "expense",
        merchant: "本地离线沙县小吃",
        sourceRef: "local-test-ref-001",
      }),
    });
    expect(ingestRes.status).toBe(202);
    const ingestJson = (await ingestRes.json()) as {
      ok: boolean;
      persisted: boolean;
      ingestAction: string;
      amountCents: number;
    };
    expect(ingestJson.ok).toBe(true);
    expect(ingestJson.persisted).toBe(true);
    expect(ingestJson.ingestAction).toBe("inserted");
    expect(ingestJson.amountCents).toBe(4250);

    // Oversized body rejected with 413
    const oversizedRes = await fetch(`${server1.url}/api/ingest/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer local-test-webhook-token",
      },
      body: JSON.stringify({ padding: "x".repeat(5000) }),
    });
    expect(oversizedRes.status).toBe(413);

    // 2. Concurrent close calls share teardown cleanly, then reboot against the same SQLite file
    await Promise.all([server1.close(), server1.close()]);
    handles.pop();

    const server2 = await startLocalServer({ ...baseConfig, trustProxy: true });
    handles.push(server2);

    // Existing session + transaction survive full restart
    const listRes = await fetch(`${server2.url}/api/transactions`, {
      headers: { cookie: sessionCookie },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      ok: boolean;
      items: Array<{ merchant: string; amountCents: number }>;
    };
    expect(listJson.ok).toBe(true);
    expect(listJson.items).toHaveLength(1);
    expect(listJson.items[0]?.merchant).toBe("本地离线沙县小吃");
    expect(listJson.items[0]?.amountCents).toBe(4250);

    // trustProxy: true + X-Forwarded-Proto: https sets Secure cookie flag
    const proxyLoginRes = await fetch(`${server2.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ password: "local-test-password" }),
    });
    expect(proxyLoginRes.status).toBe(200);
    expect(proxyLoginRes.headers.get("set-cookie")).toContain("Secure");
  });

  it("runs the built standalone dist/local-server.mjs bundle end-to-end", async () => {
    const bundlePath = resolve(process.cwd(), "dist/local-server.mjs");
    if (!existsSync(bundlePath)) {
      execFileSync(process.execPath, [resolve(process.cwd(), "scripts/build-local.mjs")], {
        cwd: process.cwd(),
        stdio: "pipe",
      });
    }

    const root = mkdtempSync(join(tmpdir(), "msl-bundle-e2e-"));
    tempDirs.push(root);
    const staticDir = join(root, "dist-web");
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><body>BUNDLE-OK</body>");

    const child = spawn(process.execPath, [bundlePath], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: "0",
        SQLITE_PATH: join(root, "bundle.db"),
        STATIC_DIR: staticDir,
        ENVIRONMENT: "bundle-smoke",
        API_TOKEN: "bundle-smoke-token",
        WEB_ADMIN_PASSWORD: "bundle-smoke-password",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      const startedUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
        let stdoutBuf = "";
        let stderrBuf = "";
        const timer = setTimeout(() => {
          rejectUrl(new Error(`Bundle server timed out.\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`));
        }, 10_000);

        child.stdout.on("data", (chunk: Buffer) => {
          stdoutBuf += chunk.toString("utf8");
          for (const line of stdoutBuf.split(/\r?\n/)) {
            if (!line.trim().startsWith("{")) continue;
            try {
              const parsed = JSON.parse(line) as { event?: string; url?: string };
              if (parsed.event === "local_server_started" && parsed.url) {
                clearTimeout(timer);
                resolveUrl(parsed.url);
                return;
              }
            } catch {
              // Wait for complete line
            }
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderrBuf += chunk.toString("utf8");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          rejectUrl(new Error(`Bundle server exited early (${code}). stderr: ${stderrBuf}`));
        });
      });

      const healthRes = await fetch(`${startedUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; dbConfigured: boolean; environment: string };
      expect(health).toMatchObject({ ok: true, dbConfigured: true, environment: "bundle-smoke" });

      const uiRes = await fetch(`${startedUrl}/`);
      expect(uiRes.status).toBe(200);
      expect(await uiRes.text()).toContain("BUNDLE-OK");
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>((resolveExit) => {
          const killTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore if already exited
            }
            resolveExit();
          }, 3000);
          child.once("close", () => {
            clearTimeout(killTimer);
            resolveExit();
          });
        });
        child.kill();
        await closed;
      }
    }
  });
});
