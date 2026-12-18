import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream";
import { createApp, type Env } from "../../apps/api/src/index.ts";
import { SqlLedgerRepository } from "../../apps/api/src/db/sql-repository.ts";
import { createSqliteExecutor } from "../../apps/api/src/db/sqlite-executor.ts";

export interface LocalServerConfig {
  host: string;
  port: number;
  sqlitePath: string;
  migrationSqlPath: string;
  staticDir: string;
  env: Omit<Env, "DB">;
  trustProxy?: boolean;
  maxBodyBytes?: number;
}

export interface LocalServerHandle {
  server: Server;
  db: DatabaseSync;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB
const SHUTDOWN_GRACE_MS = 3000;

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid PORT "${raw}": must be an integer in 0..65535`);
  }
  return parsed;
}

function parseMaxBodyBytes(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 50 * 1024 * 1024) {
    throw new Error(`Invalid MAX_BODY_BYTES "${raw}": must be an integer in 1024..52428800`);
  }
  return parsed;
}

function parseBoolFlag(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function optionalEnvString(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 解析本机／Docker 运行配置。
 * 默认路径优先相对 baseDir（开发期为仓库根目录，打包后为 dist/ 上级或显式环境变量）。
 */
export function parseLocalServerConfig(
  rawEnv: NodeJS.ProcessEnv = process.env,
  options: { baseDir?: string } = {},
): LocalServerConfig {
  const baseDir = resolve(options.baseDir ?? process.cwd());
  const host = optionalEnvString(rawEnv.HOST) ?? "127.0.0.1";
  const port = parsePort(rawEnv.PORT, 8787);
  const sqlitePathRaw = optionalEnvString(rawEnv.SQLITE_PATH) ?? "./data/ledger.db";
  const sqlitePath = sqlitePathRaw === ":memory:" ? ":memory:" : resolve(baseDir, sqlitePathRaw);

  const migrationCandidate = optionalEnvString(rawEnv.MIGRATION_SQL_PATH);
  let migrationSqlPath: string;
  if (migrationCandidate) {
    migrationSqlPath = resolve(baseDir, migrationCandidate);
  } else {
    const distMigration = resolve(baseDir, "dist/migrations/0001_init.sql");
    const repoMigration = resolve(baseDir, "apps/api/migrations/0001_init.sql");
    migrationSqlPath = existsSync(repoMigration) ? repoMigration : distMigration;
  }

  const staticCandidate = optionalEnvString(rawEnv.STATIC_DIR);
  const staticDir = staticCandidate
    ? resolve(baseDir, staticCandidate)
    : resolve(baseDir, "apps/web/dist");

  return {
    host,
    port,
    sqlitePath,
    migrationSqlPath,
    staticDir,
    trustProxy: parseBoolFlag(rawEnv.TRUST_PROXY),
    maxBodyBytes: parseMaxBodyBytes(rawEnv.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
    env: {
      API_TOKEN: optionalEnvString(rawEnv.API_TOKEN),
      WEB_ADMIN_PASSWORD: optionalEnvString(rawEnv.WEB_ADMIN_PASSWORD),
      ENVIRONMENT: optionalEnvString(rawEnv.ENVIRONMENT) ?? "local",
      LLM_API_URL: optionalEnvString(rawEnv.LLM_API_URL),
      LLM_API_KEY: optionalEnvString(rawEnv.LLM_API_KEY),
      LLM_MODEL: optionalEnvString(rawEnv.LLM_MODEL),
    },
  };
}

/**
 * 打开本机 SQLite 数据库并幂等执行初始化 Schema。
 * 启用 foreign_keys、busy_timeout 与（磁盘模式）WAL 日志模式。
 */
export function openLocalSqliteDatabase(
  sqlitePath: string,
  migrationSql: string,
): { db: DatabaseSync; repository: SqlLedgerRepository } {
  if (sqlitePath !== ":memory:") {
    mkdirSync(dirname(sqlitePath), { recursive: true });
  }
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    if (sqlitePath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    db.exec(migrationSql);
  } catch (err) {
    db.close();
    throw err;
  }
  const repository = new SqlLedgerRepository(createSqliteExecutor(db));
  return { db, repository };
}

export type StaticResolution =
  | { kind: "file"; filePath: string; contentType: string; cacheControl: string; size: number }
  | { kind: "not_found" }
  | { kind: "bad_request" };

function getCacheControl(normalizedRelPath: string): string {
  const normalized = normalizedRelPath.replace(/\\/g, "/");
  if (normalized.startsWith("assets/")) {
    return "public, max-age=31536000, immutable";
  }
  if (normalized === "index.html" || normalized === "manifest.webmanifest") {
    return "no-cache";
  }
  return "public, max-age=3600";
}

function getMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

/**
 * 静态资源解析（防路径穿越 + 归一化 Cache-Control + SPA fallback，与 Cloudflare Workers Static Assets 一致）。
 */
export function resolveStaticFile(staticDir: string, pathname: string): StaticResolution {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return { kind: "bad_request" };
  }

  if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
    return { kind: "bad_request" };
  }

  const rootDir = resolve(staticDir);
  if (!existsSync(rootDir)) {
    return { kind: "not_found" };
  }

  const trimmed = decodedPath.replace(/^\/+/, "");
  const relativeTarget = trimmed === "" ? "index.html" : trimmed;
  const candidate = resolve(rootDir, relativeTarget);

  // 严格边界检查：防止 ../ 路径穿越脱离 staticDir
  if (candidate !== rootDir && !candidate.startsWith(rootDir + sep)) {
    return { kind: "bad_request" };
  }

  try {
    const stat = statSync(candidate);
    if (stat.isFile()) {
      const normalizedRel = relative(rootDir, candidate);
      return {
        kind: "file",
        filePath: candidate,
        contentType: getMimeType(candidate),
        cacheControl: getCacheControl(normalizedRel),
        size: stat.size,
      };
    }
  } catch {
    // 命中目录或文件不存在时走后续 SPA fallback 判断
  }

  // 与 Workers Static Assets `single-page-application` 一致：无扩展名的路由回落 index.html
  const hasFileExtension = extname(relativeTarget) !== "";
  if (!hasFileExtension) {
    const indexPath = resolve(rootDir, "index.html");
    try {
      const indexStat = statSync(indexPath);
      if (indexStat.isFile()) {
        return {
          kind: "file",
          filePath: indexPath,
          contentType: "text/html; charset=utf-8",
          cacheControl: "no-cache",
          size: indexStat.size,
        };
      }
    } catch {
      return { kind: "not_found" };
    }
  }

  return { kind: "not_found" };
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload too large");
    this.name = "PayloadTooLargeError";
  }
}

class RequestAbortedError extends Error {
  constructor() {
    super("Request aborted");
    this.name = "RequestAbortedError";
  }
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        req.pause();
        rejectPromise(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolvePromise(Buffer.concat(chunks));
    };

    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const onClose = () => {
      if (settled || req.complete) {
        return;
      }
      settled = true;
      cleanup();
      rejectPromise(new RequestAbortedError());
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

function resolveRequestProtocol(req: IncomingMessage, trustProxy: boolean): "http" | "https" {
  if (trustProxy) {
    const rawProto = req.headers["x-forwarded-proto"];
    const first = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(",")[0]?.trim().toLowerCase();
    if (first === "https") {
      return "https";
    }
  }
  return "http";
}

function sanitizeHostHeader(rawHost: string | undefined, fallbackHost: string): string {
  if (!rawHost) {
    return fallbackHost;
  }
  const trimmed = rawHost.trim();
  // 仅允许合法主机名 / IPv4 / IPv6 字面量与可选端口
  if (/^[a-zA-Z0-9.\-:\[\]]+$/.test(trimmed)) {
    return trimmed;
  }
  return fallbackHost;
}

function buildFetchHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

async function writeFetchResponse(res: ServerResponse, response: Response, isHead: boolean): Promise<void> {
  res.statusCode = response.status;
  const headersWithSetCookie = response.headers as Headers & { getSetCookie?: () => string[] };
  const setCookies =
    typeof headersWithSetCookie.getSetCookie === "function"
      ? headersWithSetCookie.getSetCookie()
      : [];

  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() === "set-cookie") {
      continue;
    }
    res.setHeader(key, value);
  }
  if (setCookies.length > 0) {
    res.setHeader("set-cookie", setCookies);
  }

  if (isHead || response.status === 204 || response.status === 304) {
    res.end();
    return;
  }

  const bodyBytes = Buffer.from(await response.arrayBuffer());
  res.setHeader("content-length", String(bodyBytes.byteLength));
  res.end(bodyBytes);
}

async function handleApiRequest(
  app: ReturnType<typeof createApp>,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  env: Env,
  maxBodyBytes: number,
): Promise<void> {
  try {
    const hasBody = method !== "GET" && method !== "HEAD";
    const bodyBuffer = hasBody ? await readRequestBody(req, maxBodyBytes) : undefined;
    const request = new Request(url.toString(), {
      method,
      headers: buildFetchHeaders(req),
      body: hasBody && bodyBuffer && bodyBuffer.length > 0 ? new Uint8Array(bodyBuffer) : undefined,
    });
    const response = await app.fetch(request, env);
    await writeFetchResponse(res, response, method === "HEAD");
  } catch (err) {
    if (err instanceof RequestAbortedError) {
      if (!res.writableEnded) {
        res.destroy();
      }
      return;
    }
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (err instanceof PayloadTooLargeError) {
      res.statusCode = 413;
      res.setHeader("connection", "close");
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ ok: false, error: "Payload too large" }));
      return;
    }
    res.statusCode = 500;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: false, error: "Internal server error" }));
  }
}

function serveStaticRequest(
  staticDir: string,
  rawPathname: string,
  method: string,
  res: ServerResponse,
): void {
  if (method !== "GET" && method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("allow", "GET, HEAD");
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("Method Not Allowed");
    return;
  }

  const resolved = resolveStaticFile(staticDir, rawPathname);
  if (resolved.kind === "bad_request") {
    res.statusCode = 400;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("Bad Request");
    return;
  }
  if (resolved.kind === "not_found") {
    res.statusCode = 404;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("Not Found");
    return;
  }

  if (method === "HEAD") {
    res.statusCode = 200;
    res.setHeader("content-type", resolved.contentType);
    res.setHeader("cache-control", resolved.cacheControl);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("content-length", String(resolved.size));
    res.end();
    return;
  }

  const stream = createReadStream(resolved.filePath);
  stream.once("error", () => {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("Internal Server Error");
    } else {
      res.destroy();
    }
  });
  stream.once("open", () => {
    res.statusCode = 200;
    res.setHeader("content-type", resolved.contentType);
    res.setHeader("cache-control", resolved.cacheControl);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("content-length", String(resolved.size));
    pipeline(stream, res, () => {
      // pipeline 自动在客户端断开或写入失败时销毁读流，避免文件描述符泄漏
    });
  });
}

/**
 * 启动本机 SQLite + 静态资源同源 HTTP 服务。
 */
export async function startLocalServer(config: LocalServerConfig): Promise<LocalServerHandle> {
  if (!existsSync(config.migrationSqlPath)) {
    throw new Error(`Migration SQL file not found: ${config.migrationSqlPath}`);
  }
  const migrationSql = readFileSync(config.migrationSqlPath, "utf8");
  const { db, repository } = openLocalSqliteDatabase(config.sqlitePath, migrationSql);
  const app = createApp({ repository });
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const trustProxy = config.trustProxy === true;
  const displayHost = formatHostForUrl(config.host);
  let boundPort = config.port;

  const server = createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";

    // 仅允许 origin-form（以单个 "/" 开头，拒绝 "https://..." 与 "//..." 协议/主机覆盖攻击）
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ ok: false, error: "Invalid request target" }));
      return;
    }

    const fallbackHost = `${displayHost}:${boundPort}`;
    const host = sanitizeHostHeader(req.headers.host, fallbackHost);
    const protocol = resolveRequestProtocol(req, trustProxy);

    let url: URL;
    try {
      url = new URL(rawUrl, `${protocol}://${host}`);
    } catch {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ ok: false, error: "Invalid request URL" }));
      return;
    }

    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      void handleApiRequest(app, req, res, url, method, config.env as Env, maxBodyBytes);
      return;
    }

    const rawPathname = rawUrl.split("?", 1)[0] ?? "/";
    serveStaticRequest(config.staticDir, rawPathname, method, res);
  });

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(config.port, config.host);
    });
  } catch (err) {
    db.close();
    throw err;
  }

  const address = server.address() as AddressInfo;
  boundPort = address.port;
  const url = `http://${displayHost}:${boundPort}`;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }
    closePromise = new Promise<void>((resolveClose) => {
      const forceTimer = setTimeout(() => {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      }, SHUTDOWN_GRACE_MS);

      server.close(() => {
        clearTimeout(forceTimer);
        db.close();
        resolveClose();
      });

      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
    });
    return closePromise;
  };

  return {
    server,
    db,
    host: config.host,
    port: boundPort,
    url,
    close,
  };
}
