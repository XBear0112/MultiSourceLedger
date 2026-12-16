import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import {
  applyRulesToUncategorized,
  classifyMerchant,
  computeSourceHash,
  formatCents,
  ingestDraftsWithRepository,
  parseAmountToCents,
  parseOcrRawText,
  validateRulePattern,
  type Category,
  type ClassificationRule,
  type IngestDraft,
  type LedgerRepository,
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

export interface Env {
  API_TOKEN?: string;
  ENVIRONMENT?: string;
  DB?: D1Database;
  WEB_ADMIN_PASSWORD?: string;
  /** 可选 BYOK 纯文字 LLM（三项齐备才启用） */
  LLM_API_URL?: string;
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
}

const ALLOWED_MATCH_MODES: ReadonlySet<string> = new Set<RuleMatchMode>([
  "contains",
  "regex",
  "exact",
]);
const ALLOWED_CATEGORY_TX_TYPES: ReadonlySet<string> = new Set(["expense", "income"]);

const ALLOWED_SOURCE_TYPES: ReadonlySet<string> = new Set<SourceType>([
  "manual_web",
  "ios_shortcut_manual",
  "ios_shortcut_ocr",
  "ios_shortcut_sms",
  "wechat_csv",
  "alipay_csv",
  "bank_csv",
  "bank_email",
  "webhook_custom",
]);

const ALLOWED_DIRECTIONS: ReadonlySet<string> = new Set<TxDirection>(["out", "in"]);
const ALLOWED_TX_TYPES: ReadonlySet<string> = new Set<TxType>([
  "expense",
  "income",
  "transfer",
  "refund",
]);
const ALLOWED_STATUSES: ReadonlySet<string> = new Set<TxStatus>([
  "confirmed",
  "pending_review",
  "archived",
]);

const ALLOWED_NETWORK_TYPES: ReadonlySet<string> = new Set(["wifi", "cellular", "unknown"]);
const UNKNOWN_EDGE_VALUE = "unknown";

const SESSION_COOKIE = "ledger_session";
const SESSION_MAX_AGE_SECONDS = 2_592_000;
const MAX_BATCH_DRAFTS = 500;

export interface EdgeInfo {
  colo: string;
  country: string;
}

export interface ProbeEcho {
  probeId?: string;
  networkType?: string;
  clientSentAt?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
}

export function createApp(deps: AppDeps = {}) {
  const app = new Hono<{ Bindings: Env }>();
  const nowDate = deps.now ?? (() => new Date());
  const nowIso = (): string => nowDate().toISOString();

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

    const rawDrafts = parsedBody.drafts;
    if (!Array.isArray(rawDrafts) || rawDrafts.length < 1 || rawDrafts.length > MAX_BATCH_DRAFTS) {
      return c.json({ ok: false, error: `drafts must be an array of 1..${MAX_BATCH_DRAFTS} items` }, 400);
    }

    const drafts: IngestDraft[] = [];
    for (let index = 0; index < rawDrafts.length; index += 1) {
      const raw: unknown = rawDrafts[index];
      if (!isPlainObject(raw)) {
        return c.json({ ok: false, error: `drafts[${index}] must be an object` }, 400);
      }
      const draftSourceType = typeof raw.sourceType === "string" ? raw.sourceType : "";
      if (!ALLOWED_SOURCE_TYPES.has(draftSourceType)) {
        return c.json({ ok: false, error: `drafts[${index}].sourceType is invalid` }, 400);
      }
      const occurredAt = typeof raw.occurredAt === "string" ? raw.occurredAt.trim() : "";
      if (!occurredAt || Number.isNaN(Date.parse(occurredAt))) {
        return c.json({ ok: false, error: `drafts[${index}].occurredAt must be a valid ISO-8601 timestamp` }, 400);
      }
      const amountCents = raw.amountCents;
      if (typeof amountCents !== "number" || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
        return c.json({ ok: false, error: `drafts[${index}].amountCents must be a positive safe integer` }, 400);
      }
      const direction = typeof raw.direction === "string" ? raw.direction : "";
      const txType = typeof raw.txType === "string" ? raw.txType : "";
      if (!ALLOWED_DIRECTIONS.has(direction) || !ALLOWED_TX_TYPES.has(txType)) {
        return c.json({ ok: false, error: `drafts[${index}] has an invalid direction or txType` }, 400);
      }
      if (typeof raw.merchant !== "string") {
        return c.json({ ok: false, error: `drafts[${index}].merchant must be a string` }, 400);
      }

      drafts.push({
        sourceType: draftSourceType as SourceType,
        sourceRef: typeof raw.sourceRef === "string" ? raw.sourceRef : undefined,
        occurredAt,
        amountCents,
        currency:
          typeof raw.currency === "string" && raw.currency.trim()
            ? raw.currency.trim().toUpperCase()
            : "CNY",
        direction: direction as TxDirection,
        txType: txType as TxType,
        merchant: raw.merchant,
        accountHint: typeof raw.accountHint === "string" ? raw.accountHint : undefined,
        categoryHint: typeof raw.categoryHint === "string" ? raw.categoryHint : undefined,
        ...(typeof raw.accountId === "string" && raw.accountId.trim()
          ? { accountId: raw.accountId.trim() }
          : {}),
        ...(typeof raw.categoryId === "string" && raw.categoryId.trim()
          ? { categoryId: raw.categoryId.trim() }
          : {}),
        note: typeof raw.note === "string" ? raw.note : undefined,
        rawPayload: typeof raw.rawPayload === "string" ? raw.rawPayload : undefined,
      });
    }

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

    const filter = {
      from: query.from,
      to: query.to,
      status: status as TxStatus | undefined,
      txType: txType as TxType | undefined,
      categoryId: query.categoryId,
      accountId: query.accountId,
      keyword: query.keyword,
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

    const draft: IngestDraft = {
      sourceType: "manual_web",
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

    const result = await applyRulesToUncategorized(repo, { ruleId, now: nowIso });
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
      // 规则命中短路：绝不调用 LLM，但 llmConfigured 如实反映配置状态
      return c.json({
        ok: true,
        source: "rule",
        match,
        suggestion: null,
        llmConfigured: Boolean(classifier),
      });
    }

    if (!classifier) {
      return c.json({
        ok: true,
        source: "none",
        match: null,
        suggestion: null,
        llmConfigured: false,
      });
    }

    const categories = await repo.listCategories!();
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
      suggestion: suggestion ?? null,
      llmConfigured: true,
    });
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

  return app;
}

const app = createApp();
export default app;
