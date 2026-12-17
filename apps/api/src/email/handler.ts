import {
  ingestDraftsWithRepository,
  parseBankEmail,
  type BankEmailId,
  type LedgerRepository,
  type ReconcileStats,
} from "@ledger/core";
import { createD1Executor } from "../db/d1-executor.ts";
import { SqlLedgerRepository } from "../db/sql-repository.ts";
import type { Env } from "../index.ts";

/**
 * 与 @cloudflare/workers-types 的 ForwardableEmailMessage 结构兼容：
 * Workers 运行时可直接传入，Node Vitest 单测可构造轻量桩对象。
 */
export interface IncomingEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

export interface EmailHandlerDeps {
  repository?: LedgerRepository;
  now?: () => Date;
  logger?: (payload: Record<string, unknown>) => void;
}

export type EmailRejectReason =
  | "allowlist_not_configured"
  | "sender_not_allowed"
  | "recipient_not_allowed"
  | "email_too_large"
  | "db_not_configured";

export type EmailHandleResult =
  | { ok: false; rejected: true; reason: EmailRejectReason }
  | {
      ok: true;
      rejected: false;
      ingested: false;
      bankId: BankEmailId;
      statementPeriod: string | null;
      warningCount: number;
      warningReasons: string[];
    }
  | {
      ok: true;
      rejected: false;
      ingested: true;
      batchId: string;
      bankId: BankEmailId;
      statementPeriod: string | null;
      stats: ReconcileStats;
      warningCount: number;
      warningReasons: string[];
    };

/** 默认 5 MiB；EMAIL_MAX_BYTES 仅接受 1..25_000_000 的正整数 */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MAX_CONFIGURABLE_BYTES = 25_000_000;

function splitRules(raw: string | undefined): string[] {
  if (typeof raw !== "string") {
    return [];
  }
  return raw
    .split(/[,;]/)
    .map((rule) => rule.trim().toLowerCase())
    .filter((rule) => rule !== "");
}

function isValidDomain(domain: string): boolean {
  if (!domain || domain.length > 253) {
    return false;
  }
  const labels = domain.split(".");
  if (labels.length < 2) {
    return false;
  }
  return labels.every(
    (label) => label.length > 0 && /^[a-z0-9-]+$/.test(label) && !label.startsWith("-") && !label.endsWith("-"),
  );
}

/** 提取纯邮箱地址（兼容 "Name <a@b.com>" 与裸 "a@b.com"），一律 trim + lowercase */
function extractAddress(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const angled = trimmed.match(/<([^<>]*)>/);
  const candidate = (angled ? angled[1] ?? "" : trimmed).trim().toLowerCase();
  if (!candidate || /[\s,;<>]/.test(candidate)) {
    return null;
  }
  const at = candidate.lastIndexOf("@");
  if (at <= 0 || at === candidate.length - 1) {
    return null;
  }
  const local = candidate.slice(0, at);
  const domain = candidate.slice(at + 1);
  if (local.includes("@") || !isValidDomain(domain)) {
    return null;
  }
  return candidate;
}

function domainMatches(senderDomain: string, ruleDomain: string): boolean {
  return senderDomain === ruleDomain || senderDomain.endsWith(`.${ruleDomain}`);
}

/**
 * 发件人白名单（默认 fail-closed）：
 * - 精确地址：user@example.com
 * - 域名后缀：@cmbchina.com / *.cmbchina.com（仅匹配该域名及其子域名，绝不误放行 evilcmbchina.com）
 * - 空配置、非法规则（如 "@"、"*."）一律拒绝
 */
export function isSenderAllowed(sender: string, allowlistRaw: string | undefined): boolean {
  const address = extractAddress(sender);
  if (!address) {
    return false;
  }
  const senderDomain = address.slice(address.lastIndexOf("@") + 1);
  const rules = splitRules(allowlistRaw);
  if (rules.length === 0) {
    return false;
  }

  for (const rule of rules) {
    if (rule.startsWith("@")) {
      const ruleDomain = rule.slice(1);
      if (isValidDomain(ruleDomain) && domainMatches(senderDomain, ruleDomain)) {
        return true;
      }
      continue;
    }
    if (rule.startsWith("*.")) {
      const ruleDomain = rule.slice(2);
      if (isValidDomain(ruleDomain) && domainMatches(senderDomain, ruleDomain)) {
        return true;
      }
      continue;
    }
    const ruleAddress = extractAddress(rule);
    if (ruleAddress && ruleAddress === address) {
      return true;
    }
  }
  return false;
}

/** 收件人白名单为可选增强项：未配置时放行；已配置则按精确邮箱匹配 */
export function isRecipientAllowed(recipient: string, allowlistRaw: string | undefined): boolean {
  const rules = splitRules(allowlistRaw);
  if (rules.length === 0) {
    return true;
  }
  const address = extractAddress(recipient);
  if (!address) {
    return false;
  }
  return rules.some((rule) => extractAddress(rule) === address);
}

const CN_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * +08:00 本地年月（YYYY-MM）。
 * 不可按 UTC 切片：2027-01-01T01:00+08:00 的 UTC 是 2026-12-31T17:00Z，直接切片会回退成 2026-12。
 */
function localYearMonth(date: Date): string {
  return new Date(date.getTime() + CN_OFFSET_MS).toISOString().slice(0, 7);
}

function resolveMaxBytes(raw: string | undefined): number {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    return DEFAULT_MAX_BYTES;
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_CONFIGURABLE_BYTES) {
    return DEFAULT_MAX_BYTES;
  }
  return parsed;
}

type ReadOutcome = { ok: true; bytes: Uint8Array } | { ok: false };

/** 第二层防线：逐块累计，超限立即 cancel，绝不把整封邮件读进内存 */
async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<ReadOutcome> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 流已 cancel / 已结束，忽略
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

export async function handleEmailMessage(
  message: IncomingEmailMessage,
  env: Env,
  deps: EmailHandlerDeps = {},
): Promise<EmailHandleResult> {
  const nowDate = deps.now ?? (() => new Date());
  const nowIso = (): string => nowDate().toISOString();
  const log = (payload: Record<string, unknown>): void => {
    if (deps.logger) {
      deps.logger(payload);
      return;
    }
    console.info(JSON.stringify(payload));
  };

  // 1) 发件人白名单：fail-closed
  const senderRules = splitRules(env.ALLOWED_EMAIL_SENDERS);
  if (senderRules.length === 0) {
    message.setReject("Email ingest sender allowlist is not configured");
    log({ event: "email_rejected", reason: "allowlist_not_configured" });
    return { ok: false, rejected: true, reason: "allowlist_not_configured" };
  }
  if (!isSenderAllowed(message.from, env.ALLOWED_EMAIL_SENDERS)) {
    message.setReject("Sender not allowed");
    log({ event: "email_rejected", reason: "sender_not_allowed" });
    return { ok: false, rejected: true, reason: "sender_not_allowed" };
  }

  // 2) 可选收件人白名单
  if (!isRecipientAllowed(message.to, env.EMAIL_INGEST_RECIPIENT)) {
    message.setReject("Recipient not allowed");
    log({ event: "email_rejected", reason: "recipient_not_allowed" });
    return { ok: false, rejected: true, reason: "recipient_not_allowed" };
  }

  // 3) 体积双层防线
  const maxBytes = resolveMaxBytes(env.EMAIL_MAX_BYTES);
  if (typeof message.rawSize === "number" && message.rawSize > maxBytes) {
    message.setReject("Email exceeds the maximum allowed size");
    log({ event: "email_rejected", reason: "email_too_large", maxBytes });
    return { ok: false, rejected: true, reason: "email_too_large" };
  }

  // 4) 仓储：必须在读流之前判定，缺库时绝不把最多 5 MiB 的邮件读进内存
  const repo =
    deps.repository ?? (env.DB ? new SqlLedgerRepository(createD1Executor(env.DB)) : null);
  if (!repo) {
    message.setReject("Server database is not configured");
    log({ event: "email_rejected", reason: "db_not_configured" });
    return { ok: false, rejected: true, reason: "db_not_configured" };
  }

  // 5) 体积第二层防线：逐块累计，超限立即 cancel
  const read = await readStreamWithLimit(message.raw, maxBytes);
  if (!read.ok) {
    message.setReject("Email exceeds the maximum allowed size");
    log({ event: "email_rejected", reason: "email_too_large", maxBytes });
    return { ok: false, rejected: true, reason: "email_too_large" };
  }

  // 6) 解析与入库
  // 优先尊重邮件正文账单期与邮件自身的 Date Header：历史转发邮件绝不能被「当前月份」覆盖
  let parsed = parseBankEmail(read.bytes);
  if (
    parsed.statementPeriod === null &&
    parsed.warnings.some((warning) => warning.reason === "missing_statement_year")
  ) {
    // 仅在正文与 Date Header 都给不出年月时，才以 +08:00 本地年月兜底
    parsed = parseBankEmail(read.bytes, { referenceDate: localYearMonth(nowDate()) });
  }
  const warningReasons = parsed.warnings.map((warning) => warning.reason);

  if (parsed.drafts.length === 0) {
    // 绝不 setReject：退信会导致用户邮箱的自动转发规则被停用
    log({
      event: "email_skipped_empty",
      bankId: parsed.bankId,
      statementPeriod: parsed.statementPeriod,
      warningCount: parsed.warnings.length,
    });
    return {
      ok: true,
      rejected: false,
      ingested: false,
      bankId: parsed.bankId,
      statementPeriod: parsed.statementPeriod,
      warningCount: parsed.warnings.length,
      warningReasons,
    };
  }

  const batchId = `batch_${crypto.randomUUID()}`;
  const filename = `email:${parsed.bankId}:${parsed.statementPeriod ?? localYearMonth(nowDate())}`;

  await repo.insertImportBatch({
    id: batchId,
    sourceType: "bank_email",
    filename,
    totalCount: parsed.drafts.length,
    insertedCount: 0,
    skippedCount: 0,
    mergedCount: 0,
    createdAt: nowIso(),
  });

  // 仅走零延迟规则引擎：邮件账单可能有数十条，绝不调用外部 LLM
  const result = await ingestDraftsWithRepository(repo, parsed.drafts, {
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

  log({
    event: "email_ingested",
    batchId,
    bankId: parsed.bankId,
    statementPeriod: parsed.statementPeriod,
    totalInput: result.stats.totalInput,
    inserted: result.stats.inserted,
    merged: result.stats.merged,
    skippedDuplicate: result.stats.skippedDuplicate,
    flaggedPendingReview: result.stats.flaggedPendingReview,
    warningCount: parsed.warnings.length,
  });

  return {
    ok: true,
    rejected: false,
    ingested: true,
    batchId,
    bankId: parsed.bankId,
    statementPeriod: parsed.statementPeriod,
    stats: result.stats,
    warningCount: parsed.warnings.length,
    warningReasons,
  };
}
