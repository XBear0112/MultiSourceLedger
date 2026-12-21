import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import {
  applyHistoryToUncategorized,
  applyRulesToUncategorized,
  classifyByHistory,
  classifyMerchant,
  computeSourceHash,
  formatCents,
  ingestDraftsWithRepository,
  parseAmountToCents,
  parseOcrRawText,
  summarizeLearnedMerchantPatterns,
  validateRulePattern,
  type Account,
  type AccountKind,
  type Category,
  type ClassificationRule,
  type IngestDraft,
  type LedgerRepository,
  type MergedSourceRecord,
  type RuleMatchMode,
  type SourceType,
  type TextLlmClassifier,
  type Transaction,
  type TxDirection,
  type TxStatus,
  type TxType,
} from "@ledger/core";
import { createOpenAiCompatibleClassifier } from "./llm/openai-compatible.ts";
import { createD1Executor } from "./db/d1-executor.ts";
import { SqlLedgerRepository } from "./db/sql-repository.ts";
import { constantTimeEqual, generateRandomToken, sha256Hex } from "./auth/crypto.ts";
import { createAnalyticsRoutes } from "./routes/analytics.ts";
import { createExportRoutes } from "./routes/export.ts";
import { createIngestExtraRoutes } from "./routes/ingest-extra.ts";
import {
  handleEmailMessage,
  isRecipientAllowed,
  isSenderAllowed,
  type EmailHandleResult,
  type EmailHandlerDeps,
  type EmailRejectReason,
  type IncomingEmailMessage,
} from "./email/handler.ts";
import {
  ALLOWED_DIRECTIONS,
  ALLOWED_SOURCE_TYPES,
  ALLOWED_TX_TYPES,
  collectCategoryIdsWithDescendants,
  isPlainObject,
  parseBooleanQuery,
  validateBatchDrafts,
} from "./routes/shared.ts";

export interface Env {
  API_TOKEN?: string;
  ENVIRONMENT?: string;
  DB?: D1Database;
  WEB_ADMIN_PASSWORD?: string;
  /** 可选 BYOK 纯文字 LLM（三项齐备才启用） */
  LLM_API_URL?: string;
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
  /** 逗号/分号分隔的发件人白名单（精确地址或 @domain / *.domain）；未配置时 fail-closed */
  ALLOWED_EMAIL_SENDERS?: string;
  /** 可选：逗号/分号分隔的允许收件地址；未配置则不校验收件人 */
  EMAIL_INGEST_RECIPIENT?: string;
  /** 可选：邮件体积上限（字节，整数 1..25000000），默认 5242880（5 MiB） */
  EMAIL_MAX_BYTES?: string;
}

const ALLOWED_MATCH_MODES: ReadonlySet<string> = new Set<RuleMatchMode>([
  "contains",
  "regex",
  "exact",
]);
const ALLOWED_CATEGORY_TX_TYPES: ReadonlySet<string> = new Set(["expense", "income"]);

const ALLOWED_STATUSES: ReadonlySet<string> = new Set<TxStatus>([
  "confirmed",
  "pending_review",
  "archived",
]);

const ALLOWED_NETWORK_TYPES: ReadonlySet<string> = new Set(["wifi", "cellular", "unknown"]);
const UNKNOWN_EDGE_VALUE = "unknown";

const SESSION_COOKIE = "ledger_session";
const SESSION_MAX_AGE_SECONDS = 2_592_000;

export interface EdgeInfo {
  colo: string;
  country: string;
}

export interface ProbeEcho {
  probeId?: string;
  networkType?: string;
  clientSentAt?: string;
}

function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) {
    return null;
  }
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) {
      continue;
    }
    if (part.slice(0, index).trim() === name) {
      return part.slice(index + 1).trim() || null;
    }
  }
  return null;
}

/**
 * 安全读取 Cloudflare 边缘节点信息：Node / Vitest 环境下 `cf` 不存在时返回 "unknown"，绝不抛错。
 */
export function readEdgeInfo(raw: Request): EdgeInfo {
  const cfValue = (raw as { cf?: unknown }).cf;
  const cf =
    typeof cfValue === "object" && cfValue !== null
      ? (cfValue as Record<string, unknown>)
      : undefined;

  const rawColo = cf?.colo;
  const rawCountry = cf?.country;

  return {
    colo: typeof rawColo === "string" && rawColo.trim() ? rawColo.trim() : UNKNOWN_EDGE_VALUE,
    country:
      typeof rawCountry === "string" && rawCountry.trim() ? rawCountry.trim() : UNKNOWN_EDGE_VALUE,
  };
}

type ProbeValidation =
  | { ok: true; hasProbe: boolean; probe: ProbeEcho }
  | { ok: false; error: string };

/**
 * 校验可选的 M0 Spike 1 探针字段（raw_text 与 structured 两种 mode 均适用）。
 */
export function validateProbeFields(body: Record<string, unknown>): ProbeValidation {
  const hasProbe =
    body.probeId !== undefined || body.networkType !== undefined || body.clientSentAt !== undefined;
  const probe: ProbeEcho = {};

  if (body.probeId !== undefined) {
    if (typeof body.probeId !== "string") {
      return { ok: false, error: "probeId must be a non-empty string of 1..64 characters" };
    }
    const trimmed = body.probeId.trim();
    if (trimmed.length < 1 || trimmed.length > 64) {
      return { ok: false, error: "probeId must be a non-empty string of 1..64 characters" };
    }
    probe.probeId = trimmed;
  }

  if (body.networkType !== undefined) {
    if (typeof body.networkType !== "string" || !ALLOWED_NETWORK_TYPES.has(body.networkType)) {
      return { ok: false, error: "networkType must be one of 'wifi' | 'cellular' | 'unknown'" };
    }
    probe.networkType = body.networkType;
  }

  if (body.clientSentAt !== undefined) {
    if (
      typeof body.clientSentAt !== "string" ||
      Number.isNaN(Date.parse(body.clientSentAt))
    ) {
      return { ok: false, error: "clientSentAt must be a valid ISO-8601 timestamp string" };
    }
    probe.clientSentAt = body.clientSentAt;
  }

  return { ok: true, hasProbe, probe };
}

export interface AppDeps {
  repository?: LedgerRepository;
  now?: () => Date;
  /** 可注入的 BYOK LLM 分类器（测试用 mock / 部署时默认不注入） */
  llmClassifier?: TextLlmClassifier | null;
  /** 可注入的结构化日志接收器（测试用 mock / 运行时默认 console.error JSON） */
  logger?: (entry: Record<string, unknown>) => void;
}

export function createApp(deps: AppDeps = {}) {
  const app = new Hono<{ Bindings: Env }>();
  const nowDate = deps.now ?? (() => new Date());
  const nowIso = (): string => nowDate().toISOString();
  const emitErrorLog = (entry: Record<string, unknown>): void => {
    if (deps.logger) {
      deps.logger(entry);
      return;
    }
    console.error(JSON.stringify(entry));
  };

  app.onError((err, c) => {
    const rawMessage = err instanceof Error ? err.message : String(err);
    emitErrorLog({
      event: "api_unhandled_error",
      method: c.req.method,
      path: c.req.path,
      status: 500,
      errorName: err instanceof Error ? err.name : "UnknownError",
      errorMessage: rawMessage.slice(0, 200),
      timestamp: nowIso(),
    });
    return c.json({ ok: false, error: "Internal server error" }, 500);
  });

  const resolveRepository = (c: { env?: Env }): LedgerRepository | null => {
    if (deps.repository) {
      return deps.repository;
    }
    const db = c.env?.DB;
    return db ? new SqlLedgerRepository(createD1Executor(db)) : null;
  };

  const resolveSession = async (
    c: { req: { header: (name: string) => string | undefined }; env?: Env },
    repo: LedgerRepository | null,
  ) => {
    const token = readCookie(c.req.header("Cookie"), SESSION_COOKIE);
    if (!token || !repo) {
      return null;
    }
    const tokenHash = await sha256Hex(token);
    return repo.findValidSessionByHash(tokenHash, nowIso());
  };

  const buildSessionCookie = (c: { req: { url: string } }, token: string, maxAge: number): string => {
    const secure = new URL(c.req.url).protocol === "https:";
    return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  };

  app.use("/api/*", cors());

  app.get("/api/health", (c) => {
    const repo = resolveRepository(c);
    return c.json({
      ok: true,
      service: "multi-source-ledger-api",
      environment: c.env?.ENVIRONMENT ?? "unknown",
      timestamp: new Date().toISOString(),
      edge: readEdgeInfo(c.req.raw),
      dbConfigured: Boolean(repo),
    });
  });

  // ---------------------------------------------------------------- 鉴权

  app.post("/api/auth/login", async (c) => {
    const expectedPassword = c.env?.WEB_ADMIN_PASSWORD;
    if (!expectedPassword) {
      return c.json({ ok: false, error: "Server WEB_ADMIN_PASSWORD is not configured" }, 503);
    }
    const repo = resolveRepository(c);
    if (!repo) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }

    let parsedBody: unknown;
    try {
      parsedBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }
    if (!isPlainObject(parsedBody)) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const provided = typeof parsedBody.password === "string" ? parsedBody.password : "";
    if (!provided || !constantTimeEqual(provided, expectedPassword)) {
      return c.json({ ok: false, error: "Invalid credentials" }, 401);
    }

    const token = generateRandomToken(32);
    const tokenHash = await sha256Hex(token);
    const expiresAt = new Date(nowDate().getTime() + SESSION_MAX_AGE_SECONDS * 1000).toISOString();
    await repo.createSession({
      id: crypto.randomUUID(),
      tokenHash,
      expiresAt,
      createdAt: nowIso(),
    });

    c.header("Set-Cookie", buildSessionCookie(c, token, SESSION_MAX_AGE_SECONDS));
    return c.json({ ok: true, expiresAt });
  });

  app.post("/api/auth/logout", async (c) => {
    const repo = resolveRepository(c);
    const token = readCookie(c.req.header("Cookie"), SESSION_COOKIE);
    if (repo && token) {
      await repo.deleteSessionByHash(await sha256Hex(token));
    }
    c.header("Set-Cookie", buildSessionCookie(c, "", 0));
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", async (c) => {
    const repo = resolveRepository(c);
    if (!repo) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, authenticated: false }, 401);
    }
    return c.json({ ok: true, authenticated: true, expiresAt: session.expiresAt });
  });

  app.get("/api/auth/tokens", async (c) => {
    const repo = resolveRepository(c);
    if (!repo) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }
    return c.json({ ok: true, items: await repo.listWebhookTokens() });
  });

  app.post("/api/auth/tokens/rotate", async (c) => {
    const repo = resolveRepository(c);
    if (!repo) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    const raw = await c.req.text();
    let body: Record<string, unknown> = {};
    if (raw.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
      }
      if (!isPlainObject(parsed)) {
        return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
      }
      body = parsed;
    }

    const label =
      typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 64) : "default";
    const revokePrevious = body.revokePrevious === undefined ? true : body.revokePrevious === true;

    if (revokePrevious) {
      await repo.revokeAllWebhookTokens(nowIso());
    }

    const token = `msl_${generateRandomToken(32)}`;
    const tokenHash = await sha256Hex(token);
    const tokenPrefix = token.slice(0, 10);
    const createdAt = nowIso();
    const id = crypto.randomUUID();

    await repo.createWebhookToken({ id, label, tokenHash, tokenPrefix, createdAt });
    return c.json({ ok: true, token, record: { id, label, tokenPrefix, createdAt } }, 201);
  });

  app.delete("/api/auth/tokens/:id", async (c) => {
    const repo = resolveRepository(c);
    if (!repo) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }
    const revoked = await repo.revokeWebhookToken(c.req.param("id"), nowIso());
    if (!revoked) {
      return c.json({ ok: false, error: "Token not found" }, 404);
    }
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- 入账端口

  /**
   * 标准入账端口：
   * - 支持 structured（结构化入账）与 raw_text（iOS 本机 OCR / 短信纯文本）
   * - 鉴权：env.API_TOKEN 优先，其次 DB 内可轮换的 Webhook Bearer Token
   * - 配置 DB 后走 ingestDraftsWithRepository 持久化（跨源去重 / 合并 / 商户补强）
   */
  app.post("/api/ingest/webhook", async (c) => {
    const startedAt = Date.now();
    const requestId = crypto.randomUUID();
    const edge = readEdgeInfo(c.req.raw);
    const repo = resolveRepository(c);

    const expectedToken = c.env?.API_TOKEN?.trim();
    const authHeader = c.req.header("Authorization") ?? "";
    const providedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

    if (!expectedToken && !repo) {
      return c.json({ ok: false, error: "Server API_TOKEN is not configured" }, 503);
    }

    let authorized = false;
    if (expectedToken && providedToken && constantTimeEqual(providedToken, expectedToken)) {
      authorized = true;
    } else if (repo && providedToken) {
      const found = await repo.findActiveWebhookTokenByHash(await sha256Hex(providedToken));
      if (found) {
        authorized = true;
        await repo.touchWebhookTokenUsage(found.id, nowIso());
      }
    }
    if (!authorized) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    let parsedBody: unknown;
    try {
      parsedBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    // 边界不变量：请求体必须是纯 JSON 对象。
    if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }
    const body = parsedBody as Record<string, unknown>;

    const probeValidation = validateProbeFields(body);
    if (!probeValidation.ok) {
      return c.json({ ok: false, error: probeValidation.error }, 400);
    }
    const { hasProbe, probe } = probeValidation;

    const mode = body.mode;
    const sourceType = typeof body.sourceType === "string" ? body.sourceType : "";
    if (!ALLOWED_SOURCE_TYPES.has(sourceType)) {
      return c.json({ ok: false, error: "Invalid or unsupported sourceType" }, 400);
    }

    const finalizeTelemetry = (): {
      serverProcessingMs: number;
      telemetry: Record<string, unknown>;
    } => {
      const serverProcessingMs = Math.max(0, Date.now() - startedAt);
      return {
        serverProcessingMs,
        telemetry: {
          requestId,
          serverReceivedAt: new Date(startedAt).toISOString(),
          serverProcessingMs,
          edge,
          ...(hasProbe ? { probe } : {}),
        },
      };
    };

    /**
     * 结构化日志只允许出现非敏感字段。
     * 严禁记录 rawText / merchant / amountCents / accountHint / sourceRef / note / API_TOKEN。
     */
    const logAccepted = (
      acceptedMode: string,
      serverProcessingMs: number,
      extra: Record<string, unknown> = {},
    ): void => {
      console.info(
        JSON.stringify({
          event: "webhook_accepted",
          requestId,
          mode: acceptedMode,
          sourceType,
          colo: edge.colo,
          probeId: probe.probeId,
          networkType: probe.networkType,
          serverProcessingMs,
          ...extra,
        }),
      );
    };

    if (mode === "raw_text") {
      const rawText = typeof body.rawText === "string" ? body.rawText.trim() : "";
      if (!rawText || rawText.length > 10_000) {
        return c.json({ ok: false, error: "rawText must be 1..10000 characters" }, 400);
      }

      let capturedAt = new Date(startedAt).toISOString();
      if (body.capturedAt !== undefined) {
        const rawCapturedAt = body.capturedAt;
        if (
          typeof rawCapturedAt !== "string" ||
          !rawCapturedAt.trim() ||
          Number.isNaN(Date.parse(rawCapturedAt))
        ) {
          return c.json(
            { ok: false, error: "capturedAt must be a valid ISO-8601 timestamp" },
            400,
          );
        }
        capturedAt = rawCapturedAt.trim();
      }

      const parsed = parseOcrRawText(rawText, {
        sourceType: sourceType as SourceType,
        capturedAt,
      });

      const sourceHash = parsed.ok && parsed.draft ? await computeSourceHash(parsed.draft) : null;

      let persisted = false;
      let ingestAction: string | null = null;
      let transactionId: string | null = null;
      if (repo && parsed.ok && parsed.draft) {
        const result = await ingestDraftsWithRepository(repo, [parsed.draft], {
          now: nowIso,
          llmClassifier: resolveLlmClassifier(c),
        });
        const outcome = result.actions[0];
        persisted = true;
        ingestAction = outcome ? outcome.action : null;
        transactionId = outcome ? outcome.transactionId : null;
      }

      const { serverProcessingMs, telemetry } = finalizeTelemetry();
      logAccepted("raw_text", serverProcessingMs, {
        ocrOk: parsed.ok,
        ocrChannel: parsed.channel,
      });
      return c.json(
        {
          ok: true,
          stage: "m0_spike_ocr_parsed",
          mode: "raw_text",
          sourceType,
          receivedChars: rawText.length,
          capturedAt,
          parsed: {
            ok: parsed.ok,
            channel: parsed.channel,
            confidence: parsed.confidence,
            amountCents: parsed.amountCents,
            amountFormatted: parsed.amountFormatted,
            occurredAt: parsed.occurredAt,
            occurredAtSource: parsed.occurredAtSource,
            merchant: parsed.merchant,
            direction: parsed.direction,
            txType: parsed.txType,
            accountHint: parsed.accountHint,
            sourceRef: parsed.sourceRef,
            missingFields: parsed.missingFields,
            sourceHash,
          },
          persisted,
          ingestAction,
          transactionId,
          ...telemetry,
        },
        202,
      );
    }

    if (mode === "structured") {
      const direction = typeof body.direction === "string" ? body.direction : "out";
      const txType = typeof body.txType === "string" ? body.txType : "expense";
      const occurredAt = typeof body.occurredAt === "string" ? body.occurredAt.trim() : "";
      const merchant = typeof body.merchant === "string" ? body.merchant.trim() : "";

      if (!ALLOWED_DIRECTIONS.has(direction) || !ALLOWED_TX_TYPES.has(txType)) {
        return c.json({ ok: false, error: "Invalid direction or txType" }, 400);
      }
      if (!occurredAt || Number.isNaN(Date.parse(occurredAt))) {
        return c.json({ ok: false, error: "occurredAt must be a valid ISO-8601 timestamp" }, 400);
      }

      let amountCents: number;
      try {
        const rawAmount = body.amount;
        if (typeof rawAmount !== "string" && typeof rawAmount !== "number") {
          throw new Error("missing amount");
        }
        amountCents = parseAmountToCents(rawAmount);
      } catch {
        return c.json({ ok: false, error: "amount must be a positive monetary value (max 2 decimals)" }, 400);
      }

      const draft: IngestDraft = {
        sourceType: sourceType as SourceType,
        sourceRef: typeof body.sourceRef === "string" ? body.sourceRef : undefined,
        occurredAt,
        amountCents,
        currency: typeof body.currency === "string" && body.currency.trim() ? body.currency.trim().toUpperCase() : "CNY",
        direction: direction as TxDirection,
        txType: txType as TxType,
        merchant,
        accountHint: typeof body.accountHint === "string" ? body.accountHint : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
      };

      const sourceHash = await computeSourceHash(draft);

      let persisted = false;
      let ingestAction: string | null = null;
      let transactionId: string | null = null;
      if (repo) {
        const result = await ingestDraftsWithRepository(repo, [draft], {
          now: nowIso,
          llmClassifier: resolveLlmClassifier(c),
        });
        const outcome = result.actions[0];
        persisted = true;
        ingestAction = outcome ? outcome.action : null;
        transactionId = outcome ? outcome.transactionId : null;
      }

      const { serverProcessingMs, telemetry } = finalizeTelemetry();
      logAccepted("structured", serverProcessingMs);
      return c.json(
        {
          ok: true,
          stage: "m0_spike_validated",
          sourceHash,
          amountCents,
          amountFormatted: formatCents(amountCents),
          draft,
          persisted,
          ingestAction,
          transactionId,
          ...telemetry,
        },
        202,
      );
    }

    return c.json({ ok: false, error: "mode must be 'structured' or 'raw_text'" }, 400);
  });

  // ---------------------------------------------------------------- 批次入账

  app.post("/api/ingest/batch", async (c) => {
    const repo = resolveRepository(c);
    if (!repo) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    let parsedBody: unknown;
    try {
      parsedBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }
    if (!isPlainObject(parsedBody)) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const validation = validateBatchDrafts(parsedBody);
    if (!validation.ok) {
      return c.json({ ok: false, error: validation.error }, 400);
    }
    const drafts = validation.drafts;

    const batchSourceType =
      typeof parsedBody.sourceType === "string" && ALLOWED_SOURCE_TYPES.has(parsedBody.sourceType)
        ? (parsedBody.sourceType as SourceType)
        : (drafts[0] as IngestDraft).sourceType;
    const filename = typeof parsedBody.filename === "string" ? parsedBody.filename.slice(0, 255) : "";
    const batchId = `batch_${crypto.randomUUID()}`;
    const createdAt = nowIso();

    await repo.insertImportBatch({
      id: batchId,
      sourceType: batchSourceType,
      filename,
      totalCount: drafts.length,
      insertedCount: 0,
      skippedCount: 0,
      mergedCount: 0,
      createdAt,
    });

    // 批量导入仅走零延迟规则引擎：账单可能有数百条，逐笔外网 LLM 请求会触发 Worker 超时
    const result = await ingestDraftsWithRepository(repo, drafts, {
      importBatchId: batchId,
      now: nowIso,
    });

    if (repo.updateImportBatchStats) {
      await repo.updateImportBatchStats({
        id: batchId,
        totalCount: result.stats.totalInput,
        insertedCount: result.stats.inserted,
        skippedCount: result.stats.skippedDuplicate,
        mergedCount: result.stats.merged,
      });
    }

    return c.json({
      ok: true,
      batchId,
      stats: result.stats,
      transactions: result.transactions,
    });
  });

  // ---------------------------------------------------------------- 交易流水

  app.get("/api/transactions", async (c) => {
    const repo = resolveRepository(c);
    if (!repo) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    const query = c.req.query();
    if (query.from !== undefined && Number.isNaN(Date.parse(query.from))) {
      return c.json({ ok: false, error: "from must be a valid ISO-8601 timestamp" }, 400);
    }
    if (query.to !== undefined && Number.isNaN(Date.parse(query.to))) {
      return c.json({ ok: false, error: "to must be a valid ISO-8601 timestamp" }, 400);
    }
    const status = query.status;
    const txType = query.txType;
    if (status !== undefined && !ALLOWED_STATUSES.has(status)) {
      return c.json({ ok: false, error: "Invalid status filter" }, 400);
    }
    if (txType !== undefined && !ALLOWED_TX_TYPES.has(txType)) {
      return c.json({ ok: false, error: "Invalid txType filter" }, 400);
    }
    const sourceType = query.sourceType;
    if (sourceType !== undefined && !ALLOWED_SOURCE_TYPES.has(sourceType)) {
      return c.json({ ok: false, error: "Invalid sourceType filter" }, 400);
    }
    const uncategorizedOnlyParsed = parseBooleanQuery(query.uncategorizedOnly, "uncategorizedOnly");
    if (!uncategorizedOnlyParsed.ok) {
      return c.json({ ok: false, error: uncategorizedOnlyParsed.error }, 400);
    }
    const uncategorizedOnly = uncategorizedOnlyParsed.value;

    const excludeArchivedParsed = parseBooleanQuery(query.excludeArchived, "excludeArchived");
    if (!excludeArchivedParsed.ok) {
      return c.json({ ok: false, error: excludeArchivedParsed.error }, 400);
    }

    let limit = 50;
    if (query.limit !== undefined) {
      const parsed = Number(query.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        return c.json({ ok: false, error: "limit must be an integer in 1..200" }, 400);
      }
      limit = parsed;
    }

    let offset = 0;
    if (query.offset !== undefined) {
      const parsed = Number(query.offset);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return c.json({ ok: false, error: "offset must be an integer >= 0" }, 400);
      }
      offset = parsed;
    }

    const includeSubcategoriesParsed = parseBooleanQuery(
      query.includeSubcategories,
      "includeSubcategories",
    );
    if (!includeSubcategoriesParsed.ok) {
      return c.json({ ok: false, error: includeSubcategoriesParsed.error }, 400);
    }

    let categoryIds: string[] | undefined;
    if (includeSubcategoriesParsed.value === true && query.categoryId && repo.listCategories) {
      categoryIds = collectCategoryIdsWithDescendants(
        await repo.listCategories(),
        query.categoryId,
      );
    }

    const filter = {
      from: query.from,
      to: query.to,
      status: status as TxStatus | undefined,
      txType: txType as TxType | undefined,
      categoryId: categoryIds ? undefined : query.categoryId,
      ...(categoryIds ? { categoryIds } : {}),
      accountId: query.accountId,
      keyword: query.keyword,
      sourceType: sourceType as SourceType | undefined,
      ...(uncategorizedOnly === undefined ? {} : { uncategorizedOnly }),
      ...(excludeArchivedParsed.value === undefined
        ? {}
        : { excludeArchived: excludeArchivedParsed.value }),
      limit,
      offset,
    };

    const [items, total] = await Promise.all([
      repo.listTransactions(filter),
      repo.countTransactions(filter),
    ]);

    return c.json({ ok: true, items, total, limit, offset });
  });

  app.post("/api/transactions", async (c) => {
    const repo = resolveRepository(c);
    if (!repo) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    let parsedBody: unknown;
    try {
      parsedBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }
    if (!isPlainObject(parsedBody)) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    // 可选客户端幂等键：弱网/断网重发同一笔手工快记必须 100% 幂等，绝不重复记账。
    // 未提供时保持既有行为不变（沿用「时间+金额+商户」字段指纹）。
    let clientSourceRef: string | undefined;
    if (parsedBody.sourceRef !== undefined) {
      if (typeof parsedBody.sourceRef !== "string") {
        return c.json(
          { ok: false, error: "sourceRef must be a non-empty string of 1..128 characters" },
          400,
        );
      }
      const trimmedSourceRef = parsedBody.sourceRef.trim();
      if (trimmedSourceRef.length < 1 || trimmedSourceRef.length > 128) {
        return c.json(
          { ok: false, error: "sourceRef must be a non-empty string of 1..128 characters" },
          400,
        );
      }
      clientSourceRef = trimmedSourceRef;
    }

    const occurredAt = typeof parsedBody.occurredAt === "string" ? parsedBody.occurredAt.trim() : "";
    if (!occurredAt || Number.isNaN(Date.parse(occurredAt))) {
      return c.json({ ok: false, error: "occurredAt must be a valid ISO-8601 timestamp" }, 400);
    }
    if (typeof parsedBody.merchant !== "string") {
      return c.json({ ok: false, error: "merchant must be a string" }, 400);
    }

    const direction =
      typeof parsedBody.direction === "string" ? parsedBody.direction : "out";
    const txType = typeof parsedBody.txType === "string" ? parsedBody.txType : "expense";
    if (!ALLOWED_DIRECTIONS.has(direction) || !ALLOWED_TX_TYPES.has(txType)) {
      return c.json({ ok: false, error: "Invalid direction or txType" }, 400);
    }

    let amountCents: number;
    try {
      const rawAmount = parsedBody.amount;
      if (typeof rawAmount !== "string" && typeof rawAmount !== "number") {
        throw new Error("missing amount");
      }
      amountCents = parseAmountToCents(rawAmount);
    } catch {
      return c.json({ ok: false, error: "amount must be a positive monetary value (max 2 decimals)" }, 400);
    }

    if (typeof parsedBody.accountId === "string" && parsedBody.accountId.trim() && repo.getAccountById) {
      const account = await repo.getAccountById(parsedBody.accountId.trim());
      if (!account) {
        return c.json({ ok: false, error: "accountId does not exist" }, 400);
      }
    }
    if (
      typeof parsedBody.categoryId === "string" &&
      parsedBody.categoryId.trim() &&
      repo.getCategoryById
    ) {
      const category = await repo.getCategoryById(parsedBody.categoryId.trim());
      if (!category) {
        return c.json({ ok: false, error: "categoryId does not exist" }, 400);
      }
    }

    const draft: IngestDraft = {
      sourceType: "manual_web",
      ...(clientSourceRef !== undefined ? { sourceRef: clientSourceRef } : {}),
      occurredAt,
      amountCents,
      currency:
        typeof parsedBody.currency === "string" && parsedBody.currency.trim()
          ? parsedBody.currency.trim().toUpperCase()
          : "CNY",
      direction: direction as TxDirection,
      txType: txType as TxType,
      merchant: parsedBody.merchant.trim(),
      ...(typeof parsedBody.accountId === "string" && parsedBody.accountId.trim()
        ? { accountId: parsedBody.accountId.trim() }
        : {}),
      ...(typeof parsedBody.categoryId === "string" && parsedBody.categoryId.trim()
        ? { categoryId: parsedBody.categoryId.trim() }
        : {}),
      ...(typeof parsedBody.accountHint === "string"
        ? { accountHint: parsedBody.accountHint }
        : {}),
      ...(typeof parsedBody.categoryHint === "string"
        ? { categoryHint: parsedBody.categoryHint }
        : {}),
      note: typeof parsedBody.note === "string" ? parsedBody.note : undefined,
    };

    const result = await ingestDraftsWithRepository(repo, [draft], {
      now: nowIso,
      llmClassifier: resolveLlmClassifier(c),
    });
    const outcome = result.actions[0];
    const transaction: Transaction | undefined = result.transactions.find(
      (tx) => tx.id === outcome?.transactionId,
    );
    const action = outcome ? outcome.action : "skipped_duplicate";

    return c.json(
      { ok: true, action, transaction: transaction ?? null },
      action === "skipped_duplicate" ? 200 : 201,
    );
  });

  // ---------------------------------------------------------------- 分类与规则（M1-B）

  const resolveFullRepository = (c: { env?: Env }): LedgerRepository | null => {
    const repo = resolveRepository(c);
    if (
      !repo ||
      !repo.listCategories ||
      !repo.createCategory ||
      !repo.getCategoryById ||
      !repo.listClassificationRules ||
      !repo.createClassificationRule ||
      !repo.getClassificationRuleById ||
      !repo.updateClassificationRule ||
      !repo.deleteClassificationRule ||
      !repo.listUncategorizedTransactions
    ) {
      return null;
    }
    return repo;
  };

  /** 先验 DB（缺则 503），再验 Admin Session Cookie（缺则 401） */
  const guardLedger = async (
    c: Context<{ Bindings: Env }>,
  ): Promise<{ repo: LedgerRepository | null; status: 503 | 401 | 0 }> => {
    const repo = resolveFullRepository(c);
    if (!repo) {
      return { repo: null, status: 503 };
    }
    const session = await resolveSession(c, repo);
    if (!session) {
      return { repo: null, status: 401 };
    }
    return { repo, status: 0 };
  };

  const readJsonObject = async (
    c: Context<{ Bindings: Env }>,
  ): Promise<Record<string, unknown> | null> => {
    try {
      const parsed: unknown = await c.req.json();
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  app.get("/api/categories", async (c) => {
    const guard = await guardLedger(c);
    if (!guard.repo) {
      return c.json(
        { ok: false, error: guard.status === 503 ? "Server database is not configured" : "Unauthorized" },
        guard.status === 503 ? 503 : 401,
      );
    }
    return c.json({ ok: true, items: await guard.repo.listCategories!() });
  });

  app.post("/api/categories", async (c) => {
    const guard = await guardLedger(c);
    if (!guard.repo) {
      return c.json(
        { ok: false, error: guard.status === 503 ? "Server database is not configured" : "Unauthorized" },
        guard.status === 503 ? 503 : 401,
      );
    }
    const repo = guard.repo;
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 1 || name.length > 64) {
      return c.json({ ok: false, error: "name must be 1..64 characters" }, 400);
    }
    const txType = body.txType;
    if (typeof txType !== "string" || !ALLOWED_CATEGORY_TX_TYPES.has(txType)) {
      return c.json({ ok: false, error: "txType must be 'expense' or 'income'" }, 400);
    }

    let parentId: string | null = null;
    if (body.parentId !== undefined && body.parentId !== null) {
      if (typeof body.parentId !== "string" || !body.parentId.trim()) {
        return c.json({ ok: false, error: "parentId must be a non-empty string" }, 400);
      }
      parentId = body.parentId.trim();
      const parent = await repo.getCategoryById!(parentId);
      if (!parent) {
        return c.json({ ok: false, error: "parentId does not exist" }, 400);
      }
    }

    let sortOrder = 0;
    if (body.sortOrder !== undefined) {
      if (typeof body.sortOrder !== "number" || !Number.isInteger(body.sortOrder)) {
        return c.json({ ok: false, error: "sortOrder must be an integer" }, 400);
      }
      sortOrder = body.sortOrder;
    }

    const timestamp = nowIso();
    const category: Category = {
      id: `cat_${crypto.randomUUID()}`,
      parentId,
      name,
      txType: txType as Category["txType"],
      icon: typeof body.icon === "string" ? body.icon.slice(0, 32) : "",
      color: typeof body.color === "string" ? body.color.slice(0, 32) : "",
      sortOrder,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await repo.createCategory!(category);
    return c.json({ ok: true, category }, 201);
  });

  app.get("/api/rules", async (c) => {
    const guard = await guardLedger(c);
    if (!guard.repo) {
      return c.json(
        { ok: false, error: guard.status === 503 ? "Server database is not configured" : "Unauthorized" },
        guard.status === 503 ? 503 : 401,
      );
    }
    return c.json({ ok: true, items: await guard.repo.listClassificationRules!() });
  });

  app.post("/api/rules", async (c) => {
    const guard = await guardLedger(c);
    if (!guard.repo) {
      return c.json(
        { ok: false, error: guard.status === 503 ? "Server database is not configured" : "Unauthorized" },
        guard.status === 503 ? 503 : 401,
      );
    }
    const repo = guard.repo;
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 1 || name.length > 64) {
      return c.json({ ok: false, error: "name must be 1..64 characters" }, 400);
    }
    const matchMode = body.matchMode;
    if (typeof matchMode !== "string" || !ALLOWED_MATCH_MODES.has(matchMode)) {
      return c.json({ ok: false, error: "matchMode must be 'contains' | 'regex' | 'exact'" }, 400);
    }
    const merchantPattern =
      typeof body.merchantPattern === "string" ? body.merchantPattern : "";
    const patternCheck = validateRulePattern(merchantPattern, matchMode as RuleMatchMode);
    if (!patternCheck.ok) {
      return c.json({ ok: false, error: patternCheck.error }, 400);
    }

    let targetCategoryId: string | null = null;
    if (body.targetCategoryId !== undefined && body.targetCategoryId !== null) {
      if (typeof body.targetCategoryId !== "string" || !body.targetCategoryId.trim()) {
        return c.json({ ok: false, error: "targetCategoryId must be a non-empty string" }, 400);
      }
      targetCategoryId = body.targetCategoryId.trim();
      const category = await repo.getCategoryById!(targetCategoryId);
      if (!category) {
        return c.json({ ok: false, error: "targetCategoryId does not exist" }, 400);
      }
    }

    let targetTxType: TxType | null = null;
    if (body.targetTxType !== undefined && body.targetTxType !== null) {
      if (typeof body.targetTxType !== "string" || !ALLOWED_TX_TYPES.has(body.targetTxType)) {
        return c.json({ ok: false, error: "targetTxType is invalid" }, 400);
      }
      targetTxType = body.targetTxType as TxType;
    }

    if (targetCategoryId === null && targetTxType === null) {
      return c.json(
        { ok: false, error: "targetCategoryId and targetTxType cannot both be empty" },
        400,
      );
    }

    let priority = 100;
    if (body.priority !== undefined) {
      if (
        typeof body.priority !== "number" ||
        !Number.isInteger(body.priority) ||
        body.priority < 1 ||
        body.priority > 10000
      ) {
        return c.json({ ok: false, error: "priority must be an integer in 1..10000" }, 400);
      }
      priority = body.priority;
    }

    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return c.json({ ok: false, error: "enabled must be a boolean" }, 400);
    }
    const enabled = body.enabled === undefined ? true : body.enabled === true;

    const timestamp = nowIso();
    const rule: ClassificationRule = {
      id: `rule_${crypto.randomUUID()}`,
      name,
      priority,
      merchantPattern,
      matchMode: matchMode as RuleMatchMode,
      targetTxType,
      targetCategoryId,
      enabled,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await repo.createClassificationRule!(rule);

    const backfill =
      body.applyRetroactively === true && enabled
        ? await applyRulesToUncategorized(repo, { ruleId: rule.id, now: nowIso })
        : null;

    return c.json({ ok: true, rule, backfill }, 201);
  });

  app.post("/api/rules/apply", async (c) => {
    const guard = await guardLedger(c);
    if (!guard.repo) {
      return c.json(
        { ok: false, error: guard.status === 503 ? "Server database is not configured" : "Unauthorized" },
        guard.status === 503 ? 503 : 401,
      );
    }
    const repo = guard.repo;

    const raw = await c.req.text();
    let body: Record<string, unknown> = {};
    if (raw.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
      }
      if (!isPlainObject(parsed)) {
        return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
      }
      body = parsed;
    }

    let ruleId: string | undefined;
    if (body.ruleId !== undefined && body.ruleId !== null) {
      if (typeof body.ruleId !== "string" || !body.ruleId.trim()) {
        return c.json({ ok: false, error: "ruleId must be a non-empty string" }, 400);
      }
      ruleId = body.ruleId.trim();
      const existingRule = await repo.getClassificationRuleById!(ruleId);
      if (!existingRule) {
        return c.json({ ok: false, error: "Rule not found" }, 404);
      }
    }

    if (body.includeHistory !== undefined && typeof body.includeHistory !== "boolean") {
      return c.json({ ok: false, error: "includeHistory must be a boolean" }, 400);
    }

    const result = await applyRulesToUncategorized(repo, { ruleId, now: nowIso });
    if (body.includeHistory === true && !ruleId) {
      const historyRes = await applyHistoryToUncategorized(repo, { now: nowIso });
      return c.json({
        ok: true,
        scanned: result.scanned,
        updated: result.updated + historyRes.updated,
        updatedIds: [...result.updatedIds, ...historyRes.updatedIds],
        ruleUpdated: result.updated,
        historyUpdated: historyRes.updated,
      });
    }
    return c.json({ ok: true, ...result });
  });

  app.patch("/api/rules/:id", async (c) => {
    const guard = await guardLedger(c);
    if (!guard.repo) {
      return c.json(
        { ok: false, error: guard.status === 503 ? "Server database is not configured" : "Unauthorized" },
        guard.status === 503 ? 503 : 401,
      );
    }
    const repo = guard.repo;
    const existing = await repo.getClassificationRuleById!(c.req.param("id"));
    if (!existing) {
      return c.json({ ok: false, error: "Rule not found" }, 404);
    }
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const next: ClassificationRule = { ...existing };

    if (body.name !== undefined) {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 64) {
        return c.json({ ok: false, error: "name must be 1..64 characters" }, 400);
      }
      next.name = name;
    }
    if (body.matchMode !== undefined) {
      if (typeof body.matchMode !== "string" || !ALLOWED_MATCH_MODES.has(body.matchMode)) {
        return c.json({ ok: false, error: "matchMode must be 'contains' | 'regex' | 'exact'" }, 400);
      }
      next.matchMode = body.matchMode as RuleMatchMode;
    }
    if (body.merchantPattern !== undefined) {
      if (typeof body.merchantPattern !== "string") {
        return c.json({ ok: false, error: "merchantPattern must be a string" }, 400);
      }
      next.merchantPattern = body.merchantPattern;
    }
    if (body.merchantPattern !== undefined || body.matchMode !== undefined) {
      const patternCheck = validateRulePattern(next.merchantPattern, next.matchMode);
      if (!patternCheck.ok) {
        return c.json({ ok: false, error: patternCheck.error }, 400);
      }
    }
    if (body.targetCategoryId !== undefined) {
      if (body.targetCategoryId === null) {
        next.targetCategoryId = null;
      } else {
        if (typeof body.targetCategoryId !== "string" || !body.targetCategoryId.trim()) {
          return c.json({ ok: false, error: "targetCategoryId must be a non-empty string" }, 400);
        }
        const categoryId = body.targetCategoryId.trim();
        const category = await repo.getCategoryById!(categoryId);
        if (!category) {
          return c.json({ ok: false, error: "targetCategoryId does not exist" }, 400);
        }
        next.targetCategoryId = categoryId;
      }
    }
    if (body.targetTxType !== undefined) {
      if (body.targetTxType === null) {
        next.targetTxType = null;
      } else {
        if (typeof body.targetTxType !== "string" || !ALLOWED_TX_TYPES.has(body.targetTxType)) {
          return c.json({ ok: false, error: "targetTxType is invalid" }, 400);
        }
        next.targetTxType = body.targetTxType as TxType;
      }
    }
    if (next.targetCategoryId === null && next.targetTxType === null) {
      return c.json(
        { ok: false, error: "targetCategoryId and targetTxType cannot both be empty" },
        400,
      );
    }
    if (body.priority !== undefined) {
      if (
        typeof body.priority !== "number" ||
        !Number.isInteger(body.priority) ||
        body.priority < 1 ||
        body.priority > 10000
      ) {
        return c.json({ ok: false, error: "priority must be an integer in 1..10000" }, 400);
      }
      next.priority = body.priority;
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") {
        return c.json({ ok: false, error: "enabled must be a boolean" }, 400);
      }
      next.enabled = body.enabled;
    }

    next.updatedAt = nowIso();
    await repo.updateClassificationRule!(next);
    return c.json({ ok: true, rule: next });
  });

  app.delete("/api/rules/:id", async (c) => {
    const guard = await guardLedger(c);
    if (!guard.repo) {
      return c.json(
        { ok: false, error: guard.status === 503 ? "Server database is not configured" : "Unauthorized" },
        guard.status === 503 ? 503 : 401,
      );
    }
    const deleted = await guard.repo.deleteClassificationRule!(c.req.param("id"));
    if (!deleted) {
      return c.json({ ok: false, error: "Rule not found" }, 404);
    }
    return c.json({ ok: true });
  });

  app.post("/api/classify/suggest", async (c) => {
    const guard = await guardLedger(c);
    if (!guard.repo) {
      return c.json(
        { ok: false, error: guard.status === 503 ? "Server database is not configured" : "Unauthorized" },
        guard.status === 503 ? 503 : 401,
      );
    }
    const repo = guard.repo;
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const merchant = typeof body.merchant === "string" ? body.merchant.trim() : "";
    if (merchant.length < 1 || merchant.length > 200) {
      return c.json({ ok: false, error: "merchant must be 1..200 characters" }, 400);
    }

    let amountCents: number | undefined;
    if (body.amountCents !== undefined) {
      if (
        typeof body.amountCents !== "number" ||
        !Number.isSafeInteger(body.amountCents) ||
        body.amountCents <= 0
      ) {
        return c.json({ ok: false, error: "amountCents must be a positive safe integer" }, 400);
      }
      amountCents = body.amountCents;
    } else if (body.amount !== undefined) {
      try {
        if (typeof body.amount !== "string" && typeof body.amount !== "number") {
          throw new Error("invalid amount");
        }
        amountCents = parseAmountToCents(body.amount);
      } catch {
        return c.json({ ok: false, error: "amount must be a positive monetary value (max 2 decimals)" }, 400);
      }
    }

    if (body.direction !== undefined && !ALLOWED_DIRECTIONS.has(String(body.direction))) {
      return c.json({ ok: false, error: "Invalid direction" }, 400);
    }
    if (body.txType !== undefined && !ALLOWED_TX_TYPES.has(String(body.txType))) {
      return c.json({ ok: false, error: "Invalid txType" }, 400);
    }

    const rules = await repo.listClassificationRules!({ enabledOnly: true });
    const classifier = resolveLlmClassifier(c);
    const match = classifyMerchant(merchant, rules);
    if (match) {
      // 规则命中短路：绝不调用历史或 LLM，但 llmConfigured 如实反映配置状态
      return c.json({
        ok: true,
        source: "rule",
        match,
        historyMatch: null,
        suggestion: null,
        llmConfigured: Boolean(classifier),
      });
    }

    const categories = await repo.listCategories!();
    if (repo.listMerchantCategoryStats) {
      const stats = await repo.listMerchantCategoryStats();
      if (stats.length > 0) {
        const allowedCategoryIds = new Set(categories.map((category) => category.id));
        const historyMatch = classifyByHistory(
          {
            merchant,
            ...(typeof body.txType === "string" ? { txType: body.txType as TxType } : {}),
            allowedCategoryIds,
          },
          stats,
          { minConfidence: 0.6 },
        );
        if (historyMatch) {
          return c.json({
            ok: true,
            source: "history",
            match: null,
            historyMatch,
            suggestion: null,
            llmConfigured: Boolean(classifier),
          });
        }
      }
    }

    if (!classifier) {
      return c.json({
        ok: true,
        source: "none",
        match: null,
        historyMatch: null,
        suggestion: null,
        llmConfigured: false,
      });
    }

    let suggestion = null;
    try {
      suggestion = await classifier.suggest({
        merchant,
        ...(amountCents !== undefined ? { amountCents } : {}),
        ...(typeof body.direction === "string" ? { direction: body.direction as TxDirection } : {}),
        ...(typeof body.txType === "string" ? { txType: body.txType as TxType } : {}),
        ...(typeof body.note === "string" ? { note: body.note } : {}),
        categories,
      });
    } catch {
      suggestion = null;
    }

    return c.json({
      ok: true,
      source: suggestion ? "llm" : "none",
      match: null,
      historyMatch: null,
      suggestion: suggestion ?? null,
      llmConfigured: true,
    });
  });

  app.get("/api/classify/history-patterns", async (c) => {
    const guard = await guardLedger(c);
    if (!guard.repo) {
      return c.json(
        { ok: false, error: guard.status === 503 ? "Server database is not configured" : "Unauthorized" },
        guard.status === 503 ? 503 : 401,
      );
    }
    const repo = guard.repo;
    if (!repo.listMerchantCategoryStats) {
      return c.json({ ok: true, items: [] });
    }

    const [stats, categories, enabledRules] = await Promise.all([
      repo.listMerchantCategoryStats(),
      repo.listCategories!(),
      repo.listClassificationRules!({ enabledOnly: true }),
    ]);
    const allowedCategoryIds = new Set(categories.map((category) => category.id));
    const patterns = summarizeLearnedMerchantPatterns(stats, {
      limit: 30,
      allowedCategoryIds,
    });
    const items = patterns.map((pattern) => {
      const ruleMatch = classifyMerchant(pattern.merchant, enabledRules);
      return {
        ...pattern,
        coveredByRuleId: ruleMatch ? ruleMatch.ruleId : null,
        coveredByRuleName: ruleMatch ? ruleMatch.ruleName : null,
      };
    });

    return c.json({ ok: true, items });
  });

  // ---------------------------------------------------------------- M2-A：单笔编辑 / 批量更新 / 手动合并 / 账户

  const ALLOWED_ACCOUNT_KINDS: ReadonlySet<string> = new Set<AccountKind>([
    "cash",
    "wechat",
    "alipay",
    "debit_card",
    "credit_card",
    "other",
  ]);

  const MAX_BATCH_UPDATE_IDS = 200;

  /** 先验 DB（缺则 503），再验 Admin Session Cookie（缺则 401） */
  const guardMutations = async (
    c: Context<{ Bindings: Env }>,
  ): Promise<{ repo: LedgerRepository | null; status: 503 | 401 | 0 }> => {
    const repo = resolveRepository(c);
    if (!repo) {
      return { repo: null, status: 503 };
    }
    const session = await resolveSession(c, repo);
    if (!session) {
      return { repo: null, status: 401 };
    }
    return { repo, status: 0 };
  };

  const guardFailure = (
    c: Context<{ Bindings: Env }>,
    guard: { status: 503 | 401 | 0 },
  ) =>
    c.json(
      {
        ok: false,
        error: guard.status === 503 ? "Server database is not configured" : "Unauthorized",
      },
      guard.status === 503 ? 503 : 401,
    );

  const isIsoTimestamp = (value: string): boolean =>
    value.trim() !== "" && !Number.isNaN(Date.parse(value));

  app.post("/api/transactions/batch-update", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const rawIds = body.ids;
    if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > MAX_BATCH_UPDATE_IDS) {
      return c.json(
        { ok: false, error: `ids must be an array of 1..${MAX_BATCH_UPDATE_IDS} items` },
        400,
      );
    }
    const ids: string[] = [];
    for (const raw of rawIds) {
      if (typeof raw !== "string" || !raw.trim()) {
        return c.json({ ok: false, error: "ids must contain non-empty strings" }, 400);
      }
      const id = raw.trim();
      if (!ids.includes(id)) {
        ids.push(id);
      }
    }

    const hasCategoryId = body.categoryId !== undefined;
    const hasAccountId = body.accountId !== undefined;
    const hasTxType = body.txType !== undefined;
    const hasStatus = body.status !== undefined;
    if (!hasCategoryId && !hasAccountId && !hasTxType && !hasStatus) {
      return c.json(
        { ok: false, error: "At least one of categoryId, accountId, txType, status is required" },
        400,
      );
    }

    // 外键与白名单校验必须在任何写入之前完成，杜绝部分写入
    let categoryId: string | null | undefined;
    if (hasCategoryId) {
      if (body.categoryId === null) {
        categoryId = null;
      } else {
        if (typeof body.categoryId !== "string" || !body.categoryId.trim()) {
          return c.json({ ok: false, error: "categoryId must be a non-empty string or null" }, 400);
        }
        categoryId = body.categoryId.trim();
        if (repo.getCategoryById && !(await repo.getCategoryById(categoryId))) {
          return c.json({ ok: false, error: "categoryId does not exist" }, 400);
        }
      }
    }

    let accountId: string | null | undefined;
    if (hasAccountId) {
      if (body.accountId === null) {
        accountId = null;
      } else {
        if (typeof body.accountId !== "string" || !body.accountId.trim()) {
          return c.json({ ok: false, error: "accountId must be a non-empty string or null" }, 400);
        }
        accountId = body.accountId.trim();
        if (repo.getAccountById && !(await repo.getAccountById(accountId))) {
          return c.json({ ok: false, error: "accountId does not exist" }, 400);
        }
      }
    }

    let txType: TxType | undefined;
    if (hasTxType) {
      if (typeof body.txType !== "string" || !ALLOWED_TX_TYPES.has(body.txType)) {
        return c.json({ ok: false, error: "Invalid txType" }, 400);
      }
      txType = body.txType as TxType;
    }

    let status: TxStatus | undefined;
    if (hasStatus) {
      if (typeof body.status !== "string" || !ALLOWED_STATUSES.has(body.status)) {
        return c.json({ ok: false, error: "Invalid status" }, 400);
      }
      status = body.status as TxStatus;
    }

    const notFoundIds: string[] = [];
    let updatedCount = 0;
    const timestamp = nowIso();

    for (const id of ids) {
      const existing = await repo.getTransactionById(id);
      if (!existing) {
        notFoundIds.push(id);
        continue;
      }
      const next: Transaction = { ...existing };
      if (categoryId !== undefined) {
        next.categoryId = categoryId;
      }
      if (accountId !== undefined) {
        next.accountId = accountId;
      }
      if (txType !== undefined) {
        next.txType = txType;
      }
      if (status !== undefined) {
        next.status = status;
        if (status === "confirmed") {
          next.possibleDuplicateIds = [];
          next.reviewReason = null;
        }
      }
      next.updatedAt = timestamp;
      await repo.updateTransaction(next);
      updatedCount += 1;
    }

    return c.json({ ok: true, updatedCount, notFoundIds });
  });

  app.post("/api/transactions/batch-delete", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    if (!repo.deleteTransaction) {
      return c.json({ ok: false, error: "Delete is not supported by this repository" }, 501);
    }
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const rawIds = body.ids;
    if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > MAX_BATCH_UPDATE_IDS) {
      return c.json(
        { ok: false, error: `ids must be an array of 1..${MAX_BATCH_UPDATE_IDS} items` },
        400,
      );
    }
    const ids: string[] = [];
    for (const raw of rawIds) {
      if (typeof raw !== "string" || !raw.trim()) {
        return c.json({ ok: false, error: "ids must contain non-empty strings" }, 400);
      }
      const id = raw.trim();
      if (!ids.includes(id)) {
        ids.push(id);
      }
    }

    const notFoundIds: string[] = [];
    let deletedCount = 0;
    for (const id of ids) {
      const deleted = await repo.deleteTransaction(id);
      if (deleted) {
        deletedCount += 1;
      } else {
        notFoundIds.push(id);
      }
    }

    return c.json({ ok: true, deletedCount, notFoundIds });
  });

  app.delete("/api/transactions/:id", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    if (!repo.deleteTransaction) {
      return c.json({ ok: false, error: "Delete is not supported by this repository" }, 501);
    }
    const deleted = await repo.deleteTransaction(c.req.param("id"));
    if (!deleted) {
      return c.json({ ok: false, error: "Transaction not found" }, 404);
    }
    return c.json({ ok: true });
  });

  app.get("/api/transactions/:id", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const transaction = await guard.repo.getTransactionById(c.req.param("id"));
    if (!transaction) {
      return c.json({ ok: false, error: "Transaction not found" }, 404);
    }
    return c.json({ ok: true, transaction });
  });

  app.patch("/api/transactions/:id", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }
    const existing = await repo.getTransactionById(c.req.param("id"));
    if (!existing) {
      return c.json({ ok: false, error: "Transaction not found" }, 404);
    }

    const knownFields = [
      "categoryId",
      "accountId",
      "txType",
      "direction",
      "status",
      "merchant",
      "note",
      "occurredAt",
      "amount",
      "amountCents",
      "clearDuplicates",
    ];
    if (!knownFields.some((field) => body[field] !== undefined)) {
      return c.json({ ok: false, error: "No updatable fields provided" }, 400);
    }

    const next: Transaction = { ...existing };

    if (body.categoryId !== undefined) {
      if (body.categoryId === null) {
        next.categoryId = null;
      } else {
        if (typeof body.categoryId !== "string" || !body.categoryId.trim()) {
          return c.json({ ok: false, error: "categoryId must be a non-empty string or null" }, 400);
        }
        const categoryId = body.categoryId.trim();
        if (repo.getCategoryById && !(await repo.getCategoryById(categoryId))) {
          return c.json({ ok: false, error: "categoryId does not exist" }, 400);
        }
        next.categoryId = categoryId;
      }
    }

    if (body.accountId !== undefined) {
      if (body.accountId === null) {
        next.accountId = null;
      } else {
        if (typeof body.accountId !== "string" || !body.accountId.trim()) {
          return c.json({ ok: false, error: "accountId must be a non-empty string or null" }, 400);
        }
        const accountId = body.accountId.trim();
        if (repo.getAccountById && !(await repo.getAccountById(accountId))) {
          return c.json({ ok: false, error: "accountId does not exist" }, 400);
        }
        next.accountId = accountId;
      }
    }

    if (body.txType !== undefined) {
      if (typeof body.txType !== "string" || !ALLOWED_TX_TYPES.has(body.txType)) {
        return c.json({ ok: false, error: "Invalid txType" }, 400);
      }
      next.txType = body.txType as TxType;
    }

    if (body.direction !== undefined) {
      if (typeof body.direction !== "string" || !ALLOWED_DIRECTIONS.has(body.direction)) {
        return c.json({ ok: false, error: "Invalid direction" }, 400);
      }
      next.direction = body.direction as TxDirection;
    }

    if (body.status !== undefined) {
      if (typeof body.status !== "string" || !ALLOWED_STATUSES.has(body.status)) {
        return c.json({ ok: false, error: "Invalid status" }, 400);
      }
      next.status = body.status as TxStatus;
    }

    if (body.merchant !== undefined) {
      if (typeof body.merchant !== "string") {
        return c.json({ ok: false, error: "merchant must be a string" }, 400);
      }
      const merchant = body.merchant.trim();
      if (merchant.length > 200) {
        return c.json({ ok: false, error: "merchant must be 0..200 characters" }, 400);
      }
      next.merchant = merchant;
    }

    if (body.note !== undefined) {
      if (typeof body.note !== "string" || body.note.length > 1000) {
        return c.json({ ok: false, error: "note must be a string of 0..1000 characters" }, 400);
      }
      next.note = body.note;
    }

    if (body.occurredAt !== undefined) {
      if (typeof body.occurredAt !== "string" || !isIsoTimestamp(body.occurredAt)) {
        return c.json({ ok: false, error: "occurredAt must be a valid ISO-8601 timestamp" }, 400);
      }
      next.occurredAt = body.occurredAt.trim();
    }

    if (body.amount !== undefined && body.amountCents !== undefined) {
      return c.json(
        { ok: false, error: "amount and amountCents cannot both be provided" },
        400,
      );
    }

    if (body.amountCents !== undefined) {
      const amountCents = body.amountCents;
      if (
        typeof amountCents !== "number" ||
        !Number.isSafeInteger(amountCents) ||
        amountCents <= 0
      ) {
        return c.json({ ok: false, error: "amountCents must be a positive safe integer" }, 400);
      }
      next.amountCents = amountCents;
    } else if (body.amount !== undefined) {
      if (typeof body.amount !== "string" && typeof body.amount !== "number") {
        return c.json(
          { ok: false, error: "amount must be a positive monetary value (max 2 decimals)" },
          400,
        );
      }
      // parseAmountToCents 忽略正负号，负金额必须在入口显式拒绝（金额一律为正整型分）
      // 清理規則必須與 parseAmountToCents 完全一致，否則 "¥-5.00" 這類前綴符號可繞過攔截
      const cleanedAmount =
        typeof body.amount === "number"
          ? String(body.amount)
          : body.amount.replace(/[¥￥,\s]/g, "");
      const isNegativeAmount =
        typeof body.amount === "number" ? body.amount <= 0 : cleanedAmount.startsWith("-");
      if (isNegativeAmount) {
        return c.json(
          { ok: false, error: "amount must be a positive monetary value (max 2 decimals)" },
          400,
        );
      }
      let amountCents: number;
      try {
        amountCents = parseAmountToCents(body.amount);
      } catch {
        return c.json(
          { ok: false, error: "amount must be a positive monetary value (max 2 decimals)" },
          400,
        );
      }
      if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
        return c.json(
          { ok: false, error: "amount must be a positive monetary value (max 2 decimals)" },
          400,
        );
      }
      next.amountCents = amountCents;
    }

    if (body.clearDuplicates !== undefined) {
      if (typeof body.clearDuplicates !== "boolean") {
        return c.json({ ok: false, error: "clearDuplicates must be a boolean" }, 400);
      }
      if (body.clearDuplicates) {
        next.possibleDuplicateIds = [];
        next.reviewReason = null;
      }
    }

    // 状态流转不变量：显式确认后立即移出待确认收件匣
    if (body.status !== undefined && next.status === "confirmed") {
      next.possibleDuplicateIds = [];
      next.reviewReason = null;
    }

    next.updatedAt = nowIso();
    await repo.updateTransaction(next);
    return c.json({ ok: true, transaction: next });
  });

  app.post("/api/transactions/:id/merge", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    const targetId = c.req.param("id");
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const mergeFromId = typeof body.mergeFromId === "string" ? body.mergeFromId.trim() : "";
    if (!mergeFromId || mergeFromId === targetId) {
      return c.json({ ok: false, error: "mergeFromId must be a non-empty string different from :id" }, 400);
    }

    let preferMerchant: "target" | "source" | undefined;
    if (body.preferMerchant !== undefined) {
      if (body.preferMerchant !== "target" && body.preferMerchant !== "source") {
        return c.json({ ok: false, error: "preferMerchant must be 'target' or 'source'" }, 400);
      }
      preferMerchant = body.preferMerchant;
    }

    const target = await repo.getTransactionById(targetId);
    const source = await repo.getTransactionById(mergeFromId);
    if (!target || !source) {
      return c.json({ ok: false, error: "Transaction not found" }, 404);
    }
    if (target.status === "archived" || source.status === "archived") {
      return c.json({ ok: false, error: "Archived transactions cannot be merged" }, 409);
    }

    const sourceRecord: MergedSourceRecord = {
      sourceHash: source.sourceHash,
      sourceType: source.sourceType,
      sourceRef: source.sourceRef ?? undefined,
      occurredAt: source.occurredAt,
      merchant: source.merchant,
      accountHint: source.accountHint ?? undefined,
      rawPayload: source.rawPayload ?? undefined,
    };

    const candidates: MergedSourceRecord[] = [
      ...(target.mergedSources ?? []),
      ...(source.mergedSources ?? []),
      sourceRecord,
    ];
    const seen = new Set<string>();
    const mergedSources: MergedSourceRecord[] = [];
    for (const record of candidates) {
      if (record.sourceHash === target.sourceHash || seen.has(record.sourceHash)) {
        continue;
      }
      seen.add(record.sourceHash);
      mergedSources.push(record);
    }

    const next: Transaction = { ...target, mergedSources };

    const sourceMerchant = source.merchant.trim();
    const targetMerchantEmpty = target.merchant.trim() === "";
    if (sourceMerchant !== "" && (preferMerchant === "source" || targetMerchantEmpty)) {
      if (!targetMerchantEmpty && !next.enrichedFromMerchant) {
        next.enrichedFromMerchant = target.merchant;
      }
      next.merchant = source.merchant;
    }

    if (!next.note && source.note) {
      next.note = source.note;
    }
    if (!next.accountHint && source.accountHint) {
      next.accountHint = source.accountHint;
    }
    if (!next.categoryHint && source.categoryHint) {
      next.categoryHint = source.categoryHint;
    }
    if (next.categoryId === null && source.categoryId !== null) {
      next.categoryId = source.categoryId;
    }
    if (next.accountId === null && source.accountId !== null) {
      next.accountId = source.accountId;
    }

    const remainingDuplicates = (next.possibleDuplicateIds ?? []).filter(
      (id) => id !== source.id,
    );
    next.possibleDuplicateIds = remainingDuplicates;
    if (remainingDuplicates.length === 0) {
      next.reviewReason = null;
      next.status = "confirmed";
    }
    next.updatedAt = nowIso();

    const archived: Transaction = {
      ...source,
      status: "archived",
      possibleDuplicateIds: [],
      reviewReason: `merged_into:${target.id}`,
      updatedAt: nowIso(),
    };

    await repo.updateTransaction(next);
    await repo.updateTransaction(archived);
    if (repo.reassignSourceHashes) {
      await repo.reassignSourceHashes(source.id, target.id);
    }

    return c.json({ ok: true, transaction: next, archivedTransactionId: source.id });
  });

  app.patch("/api/categories/:id", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    if (!repo.getCategoryById || !repo.updateCategory) {
      return c.json({ ok: false, error: "Repository does not support category updates" }, 501);
    }
    const id = c.req.param("id");
    const existing = await repo.getCategoryById(id);
    if (!existing) {
      return c.json({ ok: false, error: "Category not found" }, 404);
    }
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const next: Category = { ...existing };

    if (body.name !== undefined) {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 64) {
        return c.json({ ok: false, error: "name must be 1..64 characters" }, 400);
      }
      next.name = name;
    }

    if (body.txType !== undefined) {
      if (typeof body.txType !== "string" || !ALLOWED_CATEGORY_TX_TYPES.has(body.txType)) {
        return c.json({ ok: false, error: "txType must be 'expense' or 'income'" }, 400);
      }
      next.txType = body.txType as Category["txType"];
    }

    if (body.parentId !== undefined) {
      if (body.parentId === null) {
        next.parentId = null;
      } else {
        if (typeof body.parentId !== "string" || !body.parentId.trim()) {
          return c.json({ ok: false, error: "parentId must be a non-empty string or null" }, 400);
        }
        const parentId = body.parentId.trim();
        if (parentId === id) {
          return c.json({ ok: false, error: "parentId cannot reference itself" }, 400);
        }
        const parent = await repo.getCategoryById(parentId);
        if (!parent) {
          return c.json({ ok: false, error: "parentId does not exist" }, 400);
        }
        // 循环父级检测：沿祖先链向上走访，若回到自身即拒绝
        const visited = new Set<string>();
        let cursor: string | null = parentId;
        while (cursor) {
          if (cursor === id) {
            return c.json({ ok: false, error: "parentId creates a cycle" }, 400);
          }
          if (visited.has(cursor)) {
            break;
          }
          visited.add(cursor);
          const ancestor = await repo.getCategoryById(cursor);
          cursor = ancestor?.parentId ?? null;
        }
        next.parentId = parentId;
      }
    }

    if (body.icon !== undefined) {
      if (typeof body.icon !== "string" || body.icon.length > 32) {
        return c.json({ ok: false, error: "icon must be a string of at most 32 characters" }, 400);
      }
      next.icon = body.icon;
    }

    if (body.color !== undefined) {
      if (typeof body.color !== "string" || body.color.length > 32) {
        return c.json({ ok: false, error: "color must be a string of at most 32 characters" }, 400);
      }
      next.color = body.color;
    }

    if (body.sortOrder !== undefined) {
      if (typeof body.sortOrder !== "number" || !Number.isInteger(body.sortOrder)) {
        return c.json({ ok: false, error: "sortOrder must be an integer" }, 400);
      }
      next.sortOrder = body.sortOrder;
    }

    next.updatedAt = nowIso();
    await repo.updateCategory(next);
    return c.json({ ok: true, category: next });
  });

  app.delete("/api/categories/:id", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    if (!repo.deleteCategory) {
      return c.json({ ok: false, error: "Repository does not support category deletion" }, 501);
    }
    const deleted = await repo.deleteCategory(c.req.param("id"));
    if (!deleted) {
      return c.json({ ok: false, error: "Category not found" }, 404);
    }
    return c.json({ ok: true });
  });

  const validateLast4 = (raw: unknown): { ok: true; value: string } | { ok: false } => {
    if (raw === undefined) {
      return { ok: true, value: "" };
    }
    if (typeof raw !== "string") {
      return { ok: false };
    }
    if (raw !== "" && !/^\d{4}$/.test(raw)) {
      return { ok: false };
    }
    return { ok: true, value: raw };
  };

  app.get("/api/accounts", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    if (!repo.listAccounts) {
      return c.json({ ok: false, error: "Repository does not support accounts" }, 501);
    }
    const raw = c.req.query("includeArchived");
    let includeArchived = true;
    if (raw !== undefined) {
      if (raw === "true") {
        includeArchived = true;
      } else if (raw === "false") {
        includeArchived = false;
      } else {
        return c.json({ ok: false, error: "includeArchived must be 'true' or 'false'" }, 400);
      }
    }
    return c.json({ ok: true, items: await repo.listAccounts({ includeArchived }) });
  });

  app.post("/api/accounts", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    if (!repo.createAccount) {
      return c.json({ ok: false, error: "Repository does not support accounts" }, 501);
    }
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 1 || name.length > 64) {
      return c.json({ ok: false, error: "name must be 1..64 characters" }, 400);
    }
    if (typeof body.kind !== "string" || !ALLOWED_ACCOUNT_KINDS.has(body.kind)) {
      return c.json({ ok: false, error: "Invalid account kind" }, 400);
    }
    let institution = "";
    if (body.institution !== undefined) {
      if (typeof body.institution !== "string" || body.institution.length > 64) {
        return c.json(
          { ok: false, error: "institution must be a string of at most 64 characters" },
          400,
        );
      }
      institution = body.institution;
    }
    const last4 = validateLast4(body.last4);
    if (!last4.ok) {
      return c.json({ ok: false, error: "last4 must be an empty string or exactly 4 digits" }, 400);
    }

    const timestamp = nowIso();
    const account: Account = {
      id: `acc_${crypto.randomUUID()}`,
      name,
      kind: body.kind as AccountKind,
      institution,
      last4: last4.value,
      isArchived: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await repo.createAccount(account);
    return c.json({ ok: true, account }, 201);
  });

  app.patch("/api/accounts/:id", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    if (!repo.getAccountById || !repo.updateAccount) {
      return c.json({ ok: false, error: "Repository does not support accounts" }, 501);
    }
    const existing = await repo.getAccountById(c.req.param("id"));
    if (!existing) {
      return c.json({ ok: false, error: "Account not found" }, 404);
    }
    const body = await readJsonObject(c);
    if (!body) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const next: Account = { ...existing };

    if (body.name !== undefined) {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 64) {
        return c.json({ ok: false, error: "name must be 1..64 characters" }, 400);
      }
      next.name = name;
    }
    if (body.kind !== undefined) {
      if (typeof body.kind !== "string" || !ALLOWED_ACCOUNT_KINDS.has(body.kind)) {
        return c.json({ ok: false, error: "Invalid account kind" }, 400);
      }
      next.kind = body.kind as AccountKind;
    }
    if (body.institution !== undefined) {
      if (typeof body.institution !== "string" || body.institution.length > 64) {
        return c.json(
          { ok: false, error: "institution must be a string of at most 64 characters" },
          400,
        );
      }
      next.institution = body.institution;
    }
    if (body.last4 !== undefined) {
      const last4 = validateLast4(body.last4);
      if (!last4.ok) {
        return c.json({ ok: false, error: "last4 must be an empty string or exactly 4 digits" }, 400);
      }
      next.last4 = last4.value;
    }
    if (body.isArchived !== undefined) {
      if (typeof body.isArchived !== "boolean") {
        return c.json({ ok: false, error: "isArchived must be a boolean" }, 400);
      }
      next.isArchived = body.isArchived;
    }

    next.updatedAt = nowIso();
    await repo.updateAccount(next);
    return c.json({ ok: true, account: next });
  });

  app.delete("/api/accounts/:id", async (c) => {
    const guard = await guardMutations(c);
    if (!guard.repo) {
      return guardFailure(c, guard);
    }
    const repo = guard.repo;
    if (!repo.deleteAccount) {
      return c.json({ ok: false, error: "Repository does not support accounts" }, 501);
    }
    const deleted = await repo.deleteAccount(c.req.param("id"));
    if (!deleted) {
      return c.json({ ok: false, error: "Account not found" }, 404);
    }
    return c.json({ ok: true });
  });

  function resolveLlmClassifier(c: Context<{ Bindings: Env }>): TextLlmClassifier | null {
    if (deps.llmClassifier) {
      return deps.llmClassifier;
    }
    const apiUrl = c.env?.LLM_API_URL;
    const apiKey = c.env?.LLM_API_KEY;
    const model = c.env?.LLM_MODEL;
    if (!apiUrl || !apiKey || !model) {
      return null;
    }
    try {
      return createOpenAiCompatibleClassifier({ apiUrl, apiKey, model });
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- M3 子路由
  const routeDeps = { resolveRepository, resolveSession, nowIso };
  app.route("/", createAnalyticsRoutes(routeDeps));
  app.route("/", createIngestExtraRoutes(routeDeps));
  app.route("/", createExportRoutes(routeDeps));

  return app;
}

export { handleEmailMessage, isRecipientAllowed, isSenderAllowed };
export type { EmailHandleResult, EmailHandlerDeps, EmailRejectReason, IncomingEmailMessage };

const app = createApp();

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext): Promise<void> {
    await handleEmailMessage(message as unknown as IncomingEmailMessage, env);
  },
} satisfies ExportedHandler<Env>;
