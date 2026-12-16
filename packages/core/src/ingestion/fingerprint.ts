import type { IngestDraft } from "../domain/transaction.ts";

const AMOUNT_PATTERN = /^[+-]?(\d+)(?:\.(\d{1,2}))?$/;

/**
 * 将金额字符串或数字安全转换为整型「分」（正整数），杜绝浮点乘法误差。
 * 支持常见符号与千分位格式（如 "¥1,234.50"、"35.5"、"100"）。
 */
export function parseAmountToCents(raw: string | number): number {
  const cleaned = String(raw)
    .trim()
    .replace(/[¥￥,\s]/g, "");

  const match = AMOUNT_PATTERN.exec(cleaned);
  if (!match) {
    throw new Error(`Invalid monetary amount: "${raw}"`);
  }

  const yuanPart = match[1] ?? "0";
  const centPart = (match[2] ?? "").padEnd(2, "0");
  const cents = Number.parseInt(yuanPart, 10) * 100 + Number.parseInt(centPart, 10);

  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new Error(`Amount must be a positive safe integer in cents: "${raw}"`);
  }

  return cents;
}

/** 将整型分格式化为两位小数字符串（如 3550 -> "35.50"），仅用于展示或导出 */
export function formatCents(amountCents: number): string {
  if (!Number.isSafeInteger(amountCents)) {
    throw new Error(`Invalid amountCents: ${amountCents}`);
  }
  const sign = amountCents < 0 ? "-" : "";
  const abs = Math.abs(amountCents);
  const yuan = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, "0");
  return `${sign}${yuan}.${cents}`;
}

/** 构造规范化幂等键原文（优先使用官方交易单号，无单号时使用稳定业务字段） */
export function buildFingerprintInput(draft: IngestDraft): string {
  const ref = draft.sourceRef?.trim();
  if (ref) {
    return `v1|ref|${draft.sourceType}|${ref}`;
  }

  const normalizedMerchant = draft.merchant.trim().toLowerCase().replace(/\s+/g, " ");
  const normalizedTime = draft.occurredAt.trim();
  const currency = draft.currency.trim().toUpperCase();

  return [
    "v1",
    "fields",
    draft.sourceType,
    normalizedTime,
    draft.direction,
    String(draft.amountCents),
    currency,
    normalizedMerchant,
  ].join("|");
}

/** 使用标准 Web Crypto API 计算确定性 SHA-256 十六进制指纹（Workers / Node / 浏览器通用） */
export async function computeSourceHash(draft: IngestDraft): Promise<string> {
  const payload = new TextEncoder().encode(buildFingerprintInput(draft));
  const digest = await crypto.subtle.digest("SHA-256", payload);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
