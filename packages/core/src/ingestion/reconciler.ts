import type { IngestDraft, SourceType, TxDirection, TxStatus, TxType } from "../domain/transaction.ts";
import { computeSourceHash } from "./fingerprint.ts";
import { toSimplifiedForMatch } from "./ocr-parser.ts";

export interface MergedSourceRecord {
  sourceHash: string;
  sourceType: SourceType;
  sourceRef?: string;
  occurredAt: string;
  merchant: string;
  accountHint?: string;
  rawPayload?: string;
}

export interface ReconciledTransaction {
  id: string;
  sourceHash: string;
  sourceType: SourceType;
  sourceRef: string | null;
  occurredAt: string;
  amountCents: number;
  currency: string;
  direction: TxDirection;
  txType: TxType;
  status: TxStatus;
  merchant: string;
  accountHint: string | null;
  categoryHint: string | null;
  note: string;
  rawPayload: string | null;
  /** 可逆追溯：所有合并进本条流水的原始来源记录 */
  mergedSources: MergedSourceRecord[];
  /** 若曾把银行泛型网关商户补全为真实商户，记录补强前原值 */
  enrichedFromMerchant: string | null;
  /** 存在多条歧义候选时记录疑似重复目标 ID，供待确认收件匣裁决 */
  possibleDuplicateIds: string[];
  reviewReason: string | null;
}

export interface ReconcileOptions {
  /** 跨源时间窗口（分钟），默认 10 */
  windowMinutes?: number;
}

export interface ReconcileStats {
  totalInput: number;
  inserted: number;
  skippedDuplicate: number;
  merged: number;
  enrichedMerchants: number;
  flaggedPendingReview: number;
}

export interface ReconcileResult {
  transactions: ReconciledTransaction[];
  stats: ReconcileStats;
}

const TIER3: SourceType[] = ["wechat_csv", "alipay_csv"];
const TIER2: SourceType[] = ["bank_csv", "bank_email"];
const TIER1: SourceType[] = [
  "ios_shortcut_ocr",
  "ios_shortcut_sms",
  "manual_web",
  "ios_shortcut_manual",
  "webhook_custom",
];

const GATEWAY_KEYWORDS = [
  "财付通", "財付通", "微信支付", "支付宝", "支付寶", "蚂蚁", "螞蟻",
  "网联", "網聯", "银联", "銀聯", "快捷支付", "第三方支付", "云闪付", "雲閃付",
];

const DEFAULT_WINDOW_MINUTES = 10;

function tierOf(sourceType: SourceType): number {
  if (TIER3.includes(sourceType)) {
    return 3;
  }
  if (TIER2.includes(sourceType)) {
    return 2;
  }
  return 1;
}

function normalizeMerchant(value: string): string {
  return toSimplifiedForMatch(value)
    .toLowerCase()
    .replace(/[\s\u3000()（）【】\[\]·\-—_.,，。、]/g, "");
}

/** 银行账单常见支付网关代理商户判定（支持繁简） */
export function isGenericGatewayMerchant(merchant: string): boolean {
  if (!merchant || !merchant.trim()) {
    return false;
  }
  const simplified = toSimplifiedForMatch(merchant).toLowerCase();
  const raw = merchant.toLowerCase();
  return GATEWAY_KEYWORDS.some((keyword) => simplified.includes(keyword.toLowerCase()) || raw.includes(keyword.toLowerCase()));
}

/** 网关渠道归属：wechat / alipay / neutral / null（具体商户） */
export function detectGatewayChannel(merchant: string): "wechat" | "alipay" | "neutral" | null {
  if (!merchant || !merchant.trim()) {
    return null;
  }
  const text = toSimplifiedForMatch(merchant).toLowerCase();
  if (text.includes("财付通") || text.includes("微信")) {
    return "wechat";
  }
  if (text.includes("支付宝") || text.includes("蚂蚁")) {
    return "alipay";
  }
  if (
    text.includes("网联") ||
    text.includes("银联") ||
    text.includes("快捷支付") ||
    text.includes("第三方支付") ||
    text.includes("云闪付")
  ) {
    return "neutral";
  }
  return null;
}

function commonCjkPrefixLength(a: string, b: string): number {
  let count = 0;
  const max = Math.min(a.length, b.length);
  while (count < max && a.charAt(count) === b.charAt(count)) {
    count += 1;
  }
  return count;
}

function isCjk(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 0x4e00 && code <= 0x9fff;
}

/** 商户相容性守卫：网关/空值相容；双方具体商户必须相等、互含或共用 ≥2 中文字首 */
function merchantsCompatible(a: string, b: string): boolean {
  if (!a.trim() || !b.trim()) {
    return true;
  }
  if (isGenericGatewayMerchant(a) || isGenericGatewayMerchant(b)) {
    return true;
  }
  const na = normalizeMerchant(a);
  const nb = normalizeMerchant(b);
  if (!na || !nb) {
    return true;
  }
  if (na === nb || na.includes(nb) || nb.includes(na)) {
    return true;
  }
  const prefix = commonCjkPrefixLength(na, nb);
  return prefix >= 2 && isCjk(na.charAt(0)) && isCjk(nb.charAt(0));
}

function recordSources(record: ReconciledTransaction): SourceType[] {
  const all = new Set<SourceType>([record.sourceType]);
  for (const source of record.mergedSources) {
    all.add(source.sourceType);
  }
  return Array.from(all);
}

/** 严格跨源配对规则：同源不合并、微信↔支付宝不合并、Tier2↔Tier2 不合并 */
function canPairSources(incoming: SourceType, candidateSources: SourceType[]): boolean {
  if (candidateSources.includes(incoming)) {
    return false;
  }
  const incomingTier = tierOf(incoming);
  if (incomingTier === 3) {
    if (candidateSources.some((source) => TIER3.includes(source))) {
      return false;
    }
    return candidateSources.some((source) => TIER2.includes(source) || TIER1.includes(source));
  }
  if (incomingTier === 2) {
    if (candidateSources.some((source) => TIER2.includes(source))) {
      return false;
    }
    return candidateSources.some((source) => TIER3.includes(source) || TIER1.includes(source));
  }
  return candidateSources.some((source) => TIER3.includes(source) || TIER2.includes(source));
}

function resolveChannel(merchant: string, sources: SourceType[]): "wechat" | "alipay" | "neutral" | null {
  if (sources.includes("wechat_csv")) {
    return "wechat";
  }
  if (sources.includes("alipay_csv")) {
    return "alipay";
  }
  return detectGatewayChannel(merchant);
}

function channelsCompatible(a: "wechat" | "alipay" | "neutral" | null, b: "wechat" | "alipay" | "neutral" | null): boolean {
  if (a === "wechat" && b === "alipay") {
    return false;
  }
  if (a === "alipay" && b === "wechat") {
    return false;
  }
  return true;
}

function cloneRecord(record: ReconciledTransaction): ReconciledTransaction {
  return {
    ...record,
    mergedSources: record.mergedSources.map((source) => ({ ...source })),
    possibleDuplicateIds: [...record.possibleDuplicateIds],
  };
}

function toMergedSource(draft: IngestDraft, hash: string): MergedSourceRecord {
  return {
    sourceHash: hash,
    sourceType: draft.sourceType,
    ...(draft.sourceRef ? { sourceRef: draft.sourceRef } : {}),
    occurredAt: draft.occurredAt,
    merchant: draft.merchant,
    ...(draft.accountHint ? { accountHint: draft.accountHint } : {}),
    ...(draft.rawPayload ? { rawPayload: draft.rawPayload } : {}),
  };
}

function createRecord(draft: IngestDraft, hash: string): ReconciledTransaction {
  return {
    id: "tx_" + hash.slice(0, 24),
    sourceHash: hash,
    sourceType: draft.sourceType,
    sourceRef: draft.sourceRef?.trim() || null,
    occurredAt: draft.occurredAt,
    amountCents: draft.amountCents,
    currency: draft.currency,
    direction: draft.direction,
    txType: draft.txType,
    status: "confirmed",
    merchant: draft.merchant,
    accountHint: draft.accountHint ?? null,
    categoryHint: draft.categoryHint ?? null,
    note: draft.note ?? "",
    rawPayload: draft.rawPayload ?? null,
    mergedSources: [toMergedSource(draft, hash)],
    enrichedFromMerchant: null,
    possibleDuplicateIds: [],
    reviewReason: null,
  };
}

/**
 * 双层跨源去重与商户补强引擎。
 * 第一层：sourceHash 幂等去重；第二层：时间窗 + 金额 + 方向 + 来源配对 + 商户相容性的跨源合并。
 * 顺序无关：最终商户一律为真实非网关商户；不可变：不 mutate 传入的 existing。
 */
export async function reconcileIngestDrafts(
  drafts: IngestDraft[],
  options: ReconcileOptions = {},
  existing: ReconciledTransaction[] = [],
): Promise<ReconcileResult> {
  let windowMinutes = DEFAULT_WINDOW_MINUTES;
  if (options.windowMinutes !== undefined) {
    const provided = options.windowMinutes;
    if (typeof provided !== "number" || !Number.isFinite(provided) || provided <= 0 || provided > 1440) {
      throw new RangeError("windowMinutes must be a finite number in (0, 1440]");
    }
    windowMinutes = provided;
  }
  const windowMs = windowMinutes * 60_000;

  const ledger: ReconciledTransaction[] = existing.map(cloneRecord);
  const seen = new Set<string>();
  for (const record of ledger) {
    seen.add(record.sourceHash);
    for (const source of record.mergedSources) {
      seen.add(source.sourceHash);
    }
  }

  const stats: ReconcileStats = {
    totalInput: drafts.length,
    inserted: 0,
    skippedDuplicate: 0,
    merged: 0,
    enrichedMerchants: 0,
    flaggedPendingReview: 0,
  };

  for (const draft of drafts) {
    const hash = await computeSourceHash(draft);
    if (seen.has(hash)) {
      stats.skippedDuplicate += 1;
      continue;
    }

    const incomingChannel = resolveChannel(draft.merchant, [draft.sourceType]);
    const incomingMs = Date.parse(draft.occurredAt);

    const candidates = ledger.filter((candidate) => {
      if (candidate.direction !== draft.direction) {
        return false;
      }
      if (candidate.amountCents !== draft.amountCents) {
        return false;
      }
      if (candidate.currency !== draft.currency) {
        return false;
      }
      const candidateMs = Date.parse(candidate.occurredAt);
      if (Number.isNaN(candidateMs) || Number.isNaN(incomingMs)) {
        return false;
      }
      if (Math.abs(candidateMs - incomingMs) > windowMs) {
        return false;
      }
      const sources = recordSources(candidate);
      if (!canPairSources(draft.sourceType, sources)) {
        return false;
      }
      // 官方账单之间：内部转账与日常消费绝不互相合并
      const incomingOfficial = tierOf(draft.sourceType) >= 2;
      const candidateOfficial = sources.some((source) => tierOf(source) >= 2);
      if (
        incomingOfficial &&
        candidateOfficial &&
        (draft.txType === "transfer") !== (candidate.txType === "transfer")
      ) {
        return false;
      }
      if (!channelsCompatible(incomingChannel, resolveChannel(candidate.merchant, sources))) {
        return false;
      }
      return merchantsCompatible(candidate.merchant, draft.merchant);
    });

    if (candidates.length === 0) {
      const record = createRecord(draft, hash);
      ledger.push(record);
      seen.add(hash);
      stats.inserted += 1;
      continue;
    }

    if (candidates.length >= 2) {
      const record = createRecord(draft, hash);
      record.status = "pending_review";
      record.possibleDuplicateIds = candidates.map((candidate) => candidate.id);
      record.reviewReason = "ambiguous_cross_source_match";
      ledger.push(record);
      seen.add(hash);
      stats.flaggedPendingReview += 1;
      continue;
    }

    const target = candidates[0] as ReconciledTransaction;
    const incomingTier = tierOf(draft.sourceType);
    const targetTier = Math.max(...recordSources(target).map(tierOf));
    const merged = cloneRecord(target);
    merged.mergedSources = [...merged.mergedSources, toMergedSource(draft, hash)];

    const targetIsGateway = isGenericGatewayMerchant(merged.merchant);
    const incomingIsGateway = isGenericGatewayMerchant(draft.merchant);
    const wasEnriched = merged.enrichedFromMerchant !== null;

    if (targetIsGateway && !incomingIsGateway) {
      merged.enrichedFromMerchant = merged.enrichedFromMerchant ?? merged.merchant;
      merged.merchant = draft.merchant;
    } else if (!targetIsGateway && incomingIsGateway) {
      merged.enrichedFromMerchant = merged.enrichedFromMerchant ?? draft.merchant;
    } else if (!targetIsGateway && !incomingIsGateway && incomingTier > targetTier) {
      merged.merchant = draft.merchant;
    }

    if (!wasEnriched && merged.enrichedFromMerchant !== null) {
      stats.enrichedMerchants += 1;
    }

    if (incomingTier > targetTier) {
      merged.sourceType = draft.sourceType;
      merged.sourceRef = draft.sourceRef?.trim() || merged.sourceRef;
      merged.occurredAt = draft.occurredAt;
      merged.direction = draft.direction;
      merged.txType = draft.txType;
      if (draft.accountHint) {
        merged.accountHint = draft.accountHint;
      }
      if (draft.categoryHint) {
        merged.categoryHint = draft.categoryHint;
      }
    } else {
      if (!merged.accountHint && draft.accountHint) {
        merged.accountHint = draft.accountHint;
      }
      if (!merged.categoryHint && draft.categoryHint) {
        merged.categoryHint = draft.categoryHint;
      }
    }

    if (!merged.rawPayload && draft.rawPayload) {
      merged.rawPayload = draft.rawPayload;
    }
    if (!merged.note && draft.note) {
      merged.note = draft.note;
    }

    const index = ledger.indexOf(target);
    ledger[index] = merged;
    seen.add(hash);
    stats.merged += 1;
  }

  return { transactions: ledger, stats };
}
