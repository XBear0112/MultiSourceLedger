import type { Transaction, TxType } from "../domain/transaction.ts";
import type { LedgerRepository } from "../ports/repository.ts";
import type { ApplyRulesResult } from "./classifier.ts";
import { toSimplifiedForMatch } from "./ocr-parser.ts";
import { isGenericGatewayMerchant } from "./reconciler.ts";

/** 从历史已分类流水聚合出的「商户 × 分类 × 交易类型」统计条目 */
export interface MerchantCategoryStat {
  merchant: string;
  categoryId: string;
  txType: TxType;
  count: number;
  lastOccurredAt: string;
}

export type HistoryMatchStrategy = "exact" | "core" | "similar";

export interface HistoryClassificationMatch {
  categoryId: string;
  txType: TxType;
  confidence: number;
  strategy: HistoryMatchStrategy;
  matchedMerchant: string;
  sampleCount: number;
  consistency: number;
}

export interface LearnedMerchantPattern {
  merchant: string;
  normalizedCore: string;
  categoryId: string;
  txType: TxType;
  matchCount: number;
  totalCount: number;
  consistency: number;
  lastOccurredAt: string;
}

const DEFAULT_MIN_CONFIDENCE = 0.7;
const EXACT_CONSISTENCY_FLOOR = 0.6;
const CORE_CONSISTENCY_FLOOR = 0.65;
const SIMILAR_MIN_SCORE = 0.55;
const SIMILAR_BEST_FLOOR = 0.6;
const SIMILAR_CONSISTENCY_FLOOR = 0.65;
const LEARNED_CONSISTENCY_FLOOR = 0.65;
const DEFAULT_LEARNED_LIMIT = 30;

const BRACKET_SEGMENT_REGEX = /\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g;
const DELIMITED_BRANCH_REGEX =
  /[-—·\s]+(?:no\.?\s*\d+|#\d+|\d+号?店|[\u4e00-\u9fff]{1,8}(?:分店|旗舰店|专卖店|门店|店))$/i;
const TRAILING_BRANCH_REGEX = /(?:no\.?\s*\d+|#\d+|\d+号?店|旗舰店|专卖店|分店|门店)$/i;
const PUNCTUATION_STRIP_REGEX = /[\s\u3000·\-—_.,，。、/\\|]+/g;

/** 精确归一化：繁转简 + trim + 小写 + 折叠空白 */
export function normalizeMerchantExact(merchant: string): string {
  if (typeof merchant !== "string") {
    return "";
  }
  return toSimplifiedForMatch(merchant).trim().toLowerCase().replace(/\s+/g, " ");
}

/** 核心商户名归一化：剥离括号店名、尾部分店后缀及常见标点空白 */
export function normalizeMerchantCore(merchant: string): string {
  if (typeof merchant !== "string") {
    return "";
  }
  let text = toSimplifiedForMatch(merchant).trim().toLowerCase();
  text = text.replace(BRACKET_SEGMENT_REGEX, "").trim();
  if (text.length >= 2) {
    const delimitedStripped = text.replace(DELIMITED_BRANCH_REGEX, "").trim();
    if (delimitedStripped.length >= 2) {
      text = delimitedStripped;
    }
  }
  text = text.replace(PUNCTUATION_STRIP_REGEX, "");
  if (text.length >= 2) {
    const stripped = text.replace(TRAILING_BRANCH_REGEX, "");
    if (stripped.length >= 2) {
      text = stripped;
    }
  }
  return text.replace(PUNCTUATION_STRIP_REGEX, "");
}

/** 字符 2-gram 多重集 Dice 相似度 */
export function bigramDiceSimilarity(a: string, b: string): number {
  if (a.length === 0 || b.length === 0) {
    return 0;
  }
  if (a.length < 2 || b.length < 2) {
    return a === b ? 1 : 0;
  }
  const counts = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i += 1) {
    const gram = a.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const gram = b.slice(i, i + 2);
    const remaining = counts.get(gram) ?? 0;
    if (remaining > 0) {
      intersection += 1;
      counts.set(gram, remaining - 1);
    }
  }
  const totalGrams = a.length - 1 + (b.length - 1);
  return totalGrams > 0 ? (2 * intersection) / totalGrams : 0;
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let len = 0;
  while (len < max && a.charCodeAt(len) === b.charCodeAt(len)) {
    len += 1;
  }
  return len;
}

function isTxTypeCompatible(queryTxType: TxType | undefined, entryTxType: TxType): boolean {
  if (queryTxType === undefined) {
    return entryTxType !== "transfer";
  }
  if (queryTxType === "expense") {
    return entryTxType === "expense";
  }
  if (queryTxType === "income") {
    return entryTxType === "income";
  }
  if (queryTxType === "refund") {
    return entryTxType === "refund" || entryTxType === "expense";
  }
  return false;
}

interface AggBucket {
  categoryId: string;
  txType: TxType;
  count: number;
  lastOccurredAt: string;
  matchedMerchant: string;
  matchedMerchantCount: number;
}

function aggregateByCategory(
  entries: ReadonlyArray<MerchantCategoryStat>,
): { winner: AggBucket | null; totalCount: number } {
  const byCategory = new Map<string, AggBucket>();
  let totalCount = 0;
  for (const entry of entries) {
    totalCount += entry.count;
    const existing = byCategory.get(entry.categoryId);
    if (!existing) {
      byCategory.set(entry.categoryId, {
        categoryId: entry.categoryId,
        txType: entry.txType,
        count: entry.count,
        lastOccurredAt: entry.lastOccurredAt,
        matchedMerchant: entry.merchant,
        matchedMerchantCount: entry.count,
      });
      continue;
    }
    existing.count += entry.count;
    if (entry.lastOccurredAt > existing.lastOccurredAt) {
      existing.lastOccurredAt = entry.lastOccurredAt;
      existing.txType = entry.txType;
    }
    if (entry.count > existing.matchedMerchantCount) {
      existing.matchedMerchant = entry.merchant;
      existing.matchedMerchantCount = entry.count;
    }
  }

  let winner: AggBucket | null = null;
  for (const bucket of byCategory.values()) {
    if (!winner) {
      winner = bucket;
      continue;
    }
    if (bucket.count !== winner.count) {
      if (bucket.count > winner.count) {
        winner = bucket;
      }
      continue;
    }
    if (bucket.lastOccurredAt !== winner.lastOccurredAt) {
      if (bucket.lastOccurredAt > winner.lastOccurredAt) {
        winner = bucket;
      }
      continue;
    }
    if (bucket.categoryId < winner.categoryId) {
      winner = bucket;
    }
  }
  return { winner, totalCount };
}

/**
 * 基于历史已分类流水（商户名 + 交易类型）自动推断分类。
 * 三级匹配（精确 → 核心名 → 相似度），精确/核心命中但一致性不足时立即返回 null（防穿透）。
 */
export function classifyByHistory(
  input: {
    merchant: string;
    txType?: TxType;
    allowedCategoryIds?: ReadonlySet<string>;
  },
  stats: ReadonlyArray<MerchantCategoryStat>,
  options: { minConfidence?: number } = {},
): HistoryClassificationMatch | null {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  if (typeof input.merchant !== "string" || input.merchant.trim() === "") {
    return null;
  }
  if (input.txType === "transfer") {
    return null;
  }
  if (isGenericGatewayMerchant(input.merchant)) {
    return null;
  }
  if (!Array.isArray(stats) || stats.length === 0) {
    return null;
  }

  const queryExact = normalizeMerchantExact(input.merchant);
  const queryCore = normalizeMerchantCore(input.merchant);

  const eligible = stats.filter((entry) => {
    if (!entry || entry.count <= 0 || !entry.categoryId || entry.categoryId.trim() === "") {
      return false;
    }
    if (input.allowedCategoryIds && !input.allowedCategoryIds.has(entry.categoryId)) {
      return false;
    }
    if (!entry.merchant || isGenericGatewayMerchant(entry.merchant)) {
      return false;
    }
    return isTxTypeCompatible(input.txType, entry.txType);
  });

  if (eligible.length === 0) {
    return null;
  }

  // Tier 1: Exact match
  const exactMatches = eligible.filter(
    (entry) => normalizeMerchantExact(entry.merchant) === queryExact,
  );
  if (exactMatches.length > 0) {
    const { winner, totalCount } = aggregateByCategory(exactMatches);
    if (!winner || totalCount === 0) {
      return null;
    }
    const consistency = winner.count / totalCount;
    if (consistency < EXACT_CONSISTENCY_FLOOR) {
      // 防穿透：精确历史存在歧义时不再降级到模糊匹配
      return null;
    }
    const confidence = Number((consistency * (totalCount >= 2 ? 0.96 : 0.88)).toFixed(4));
    if (confidence < minConfidence) {
      return null;
    }
    return {
      categoryId: winner.categoryId,
      txType: winner.txType,
      confidence,
      strategy: "exact",
      matchedMerchant: winner.matchedMerchant,
      sampleCount: totalCount,
      consistency,
    };
  }

  // Tier 2: Core name match
  if (queryCore.length >= 2) {
    const coreMatches = eligible.filter(
      (entry) => normalizeMerchantCore(entry.merchant) === queryCore,
    );
    if (coreMatches.length > 0) {
      const { winner, totalCount } = aggregateByCategory(coreMatches);
      if (!winner || totalCount === 0) {
        return null;
      }
      const consistency = winner.count / totalCount;
      if (consistency < CORE_CONSISTENCY_FLOOR) {
        // 防穿透：核心商户历史存在歧义时不再降级到相似度匹配
        return null;
      }
      const confidence = Number((consistency * (totalCount >= 2 ? 0.9 : 0.82)).toFixed(4));
      if (confidence < minConfidence) {
        return null;
      }
      return {
        categoryId: winner.categoryId,
        txType: winner.txType,
        confidence,
        strategy: "core",
        matchedMerchant: winner.matchedMerchant,
        sampleCount: totalCount,
        consistency,
      };
    }
  }

  // Tier 3: Similar merchant name match
  if (queryCore.length < 2) {
    return null;
  }

  interface GroupedCandidate {
    candCore: string;
    categoryId: string;
    txType: TxType;
    count: number;
    lastOccurredAt: string;
    representativeMerchant: string;
    representativeCount: number;
  }
  const groupedCandidates = new Map<string, GroupedCandidate>();
  for (const entry of eligible) {
    const candCore = normalizeMerchantCore(entry.merchant);
    if (candCore.length < 2) {
      continue;
    }
    const key = `${candCore}\0${entry.categoryId}`;
    const existing = groupedCandidates.get(key);
    if (!existing) {
      groupedCandidates.set(key, {
        candCore,
        categoryId: entry.categoryId,
        txType: entry.txType,
        count: entry.count,
        lastOccurredAt: entry.lastOccurredAt,
        representativeMerchant: entry.merchant,
        representativeCount: entry.count,
      });
      continue;
    }
    existing.count += entry.count;
    if (entry.lastOccurredAt > existing.lastOccurredAt) {
      existing.lastOccurredAt = entry.lastOccurredAt;
      existing.txType = entry.txType;
    }
    if (entry.count > existing.representativeCount) {
      existing.representativeMerchant = entry.merchant;
      existing.representativeCount = entry.count;
    }
  }

  interface CategoryScore {
    categoryId: string;
    txType: TxType;
    score: number;
    bestSim: number;
    matchedMerchant: string;
    sampleCount: number;
    lastOccurredAt: string;
  }
  const scoresByCategory = new Map<string, CategoryScore>();
  let totalScore = 0;

  for (const group of groupedCandidates.values()) {
    const candCore = group.candCore;
    const shorter = Math.min(queryCore.length, candCore.length);
    const longer = Math.max(queryCore.length, candCore.length);
    let sim = 0;

    if (
      (queryCore.includes(candCore) || candCore.includes(queryCore)) &&
      shorter >= 2 &&
      shorter / longer >= 0.45
    ) {
      sim = 0.62 + 0.33 * (shorter / longer);
    } else {
      const dice = bigramDiceSimilarity(queryCore, candCore);
      const prefixLen = commonPrefixLength(queryCore, candCore);
      const prefixSim =
        prefixLen >= 3 && prefixLen / longer >= 0.5 ? 0.62 + 0.3 * (prefixLen / longer) : 0;
      sim = Math.max(dice, prefixSim);
    }

    if (sim < SIMILAR_MIN_SCORE) {
      continue;
    }

    const weight = sim * (1 + Math.log2(group.count));
    totalScore += weight;

    const existing = scoresByCategory.get(group.categoryId);
    if (!existing) {
      scoresByCategory.set(group.categoryId, {
        categoryId: group.categoryId,
        txType: group.txType,
        score: weight,
        bestSim: sim,
        matchedMerchant: group.representativeMerchant,
        sampleCount: group.count,
        lastOccurredAt: group.lastOccurredAt,
      });
      continue;
    }
    existing.score += weight;
    existing.sampleCount += group.count;
    if (sim > existing.bestSim) {
      existing.bestSim = sim;
      existing.matchedMerchant = group.representativeMerchant;
      existing.txType = group.txType;
    }
    if (group.lastOccurredAt > existing.lastOccurredAt) {
      existing.lastOccurredAt = group.lastOccurredAt;
    }
  }

  if (scoresByCategory.size === 0 || totalScore === 0) {
    return null;
  }

  let winner: CategoryScore | null = null;
  for (const candidate of scoresByCategory.values()) {
    if (!winner) {
      winner = candidate;
      continue;
    }
    if (candidate.score !== winner.score) {
      if (candidate.score > winner.score) {
        winner = candidate;
      }
      continue;
    }
    if (candidate.bestSim !== winner.bestSim) {
      if (candidate.bestSim > winner.bestSim) {
        winner = candidate;
      }
      continue;
    }
    if (candidate.lastOccurredAt !== winner.lastOccurredAt) {
      if (candidate.lastOccurredAt > winner.lastOccurredAt) {
        winner = candidate;
      }
      continue;
    }
    if (candidate.categoryId < winner.categoryId) {
      winner = candidate;
    }
  }

  if (!winner) {
    return null;
  }

  const consistency = winner.score / totalScore;
  if (winner.bestSim < SIMILAR_BEST_FLOOR || consistency < SIMILAR_CONSISTENCY_FLOOR) {
    return null;
  }
  const confidence = Number(Math.min(0.84, winner.bestSim * consistency * 0.95).toFixed(4));
  if (confidence < minConfidence) {
    return null;
  }
  return {
    categoryId: winner.categoryId,
    txType: winner.txType,
    confidence,
    strategy: "similar",
    matchedMerchant: winner.matchedMerchant,
    sampleCount: winner.sampleCount,
    consistency,
  };
}

/** 汇总从历史流水中学到的高频稳定「商户 → 分类」模式（供设置页展示与一键固化） */
export function summarizeLearnedMerchantPatterns(
  stats: ReadonlyArray<MerchantCategoryStat>,
  options: { limit?: number; allowedCategoryIds?: ReadonlySet<string> } = {},
): LearnedMerchantPattern[] {
  const limit = options.limit ?? DEFAULT_LEARNED_LIMIT;
  if (!Array.isArray(stats) || stats.length === 0 || limit <= 0) {
    return [];
  }

  interface PatternGroup {
    normalizedCore: string;
    txType: TxType;
    byCategory: Map<string, number>;
    merchantCounts: Map<string, number>;
    totalCount: number;
    lastOccurredAt: string;
  }
  const groups = new Map<string, PatternGroup>();

  for (const entry of stats) {
    if (!entry || entry.count <= 0 || !entry.categoryId || entry.categoryId.trim() === "") {
      continue;
    }
    if (entry.txType === "transfer") {
      continue;
    }
    if (options.allowedCategoryIds && !options.allowedCategoryIds.has(entry.categoryId)) {
      continue;
    }
    if (!entry.merchant || entry.merchant.trim() === "" || isGenericGatewayMerchant(entry.merchant)) {
      continue;
    }
    const core = normalizeMerchantCore(entry.merchant);
    const keyCore = core.length >= 2 ? core : normalizeMerchantExact(entry.merchant);
    if (!keyCore) {
      continue;
    }
    const groupKey = `${keyCore}\0${entry.txType}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        normalizedCore: keyCore,
        txType: entry.txType,
        byCategory: new Map<string, number>(),
        merchantCounts: new Map<string, number>(),
        totalCount: 0,
        lastOccurredAt: entry.lastOccurredAt,
      };
      groups.set(groupKey, group);
    }
    group.totalCount += entry.count;
    group.byCategory.set(entry.categoryId, (group.byCategory.get(entry.categoryId) ?? 0) + entry.count);
    group.merchantCounts.set(entry.merchant, (group.merchantCounts.get(entry.merchant) ?? 0) + entry.count);
    if (entry.lastOccurredAt > group.lastOccurredAt) {
      group.lastOccurredAt = entry.lastOccurredAt;
    }
  }

  const patterns: LearnedMerchantPattern[] = [];
  for (const group of groups.values()) {
    let bestCategoryId = "";
    let bestCount = 0;
    for (const [categoryId, count] of group.byCategory.entries()) {
      if (count > bestCount || (count === bestCount && categoryId < bestCategoryId)) {
        bestCategoryId = categoryId;
        bestCount = count;
      }
    }
    if (!bestCategoryId || group.totalCount === 0) {
      continue;
    }
    const consistency = bestCount / group.totalCount;
    if (consistency < LEARNED_CONSISTENCY_FLOOR) {
      continue;
    }

    let repMerchant = "";
    let repCount = 0;
    for (const [merchant, count] of group.merchantCounts.entries()) {
      if (count > repCount || (count === repCount && merchant.length < repMerchant.length)) {
        repMerchant = merchant;
        repCount = count;
      }
    }

    patterns.push({
      merchant: repMerchant,
      normalizedCore: group.normalizedCore,
      categoryId: bestCategoryId,
      txType: group.txType,
      matchCount: bestCount,
      totalCount: group.totalCount,
      consistency,
      lastOccurredAt: group.lastOccurredAt,
    });
  }

  patterns.sort((a, b) => {
    if (b.totalCount !== a.totalCount) {
      return b.totalCount - a.totalCount;
    }
    if (b.lastOccurredAt !== a.lastOccurredAt) {
      return b.lastOccurredAt < a.lastOccurredAt ? -1 : 1;
    }
    return a.merchant < b.merchant ? -1 : a.merchant > b.merchant ? 1 : 0;
  });

  return patterns.slice(0, limit);
}

const EMPTY_APPLY_RESULT: ApplyRulesResult = { scanned: 0, updated: 0, updatedIds: [] };

/**
 * 基于历史已分类流水回溯补全未分类交易。
 * 核心不变量：绝不修改已有 categoryId 的交易，也绝不触碰 archived 软删交易。
 */
export async function applyHistoryToUncategorized(
  repo: LedgerRepository,
  options: { minConfidence?: number; now?: () => string } = {},
): Promise<ApplyRulesResult> {
  if (!repo.listMerchantCategoryStats || !repo.listUncategorizedTransactions) {
    return { ...EMPTY_APPLY_RESULT, updatedIds: [] };
  }
  const now = options.now ?? (() => new Date().toISOString());
  const stats = await repo.listMerchantCategoryStats();
  if (!Array.isArray(stats) || stats.length === 0) {
    return { ...EMPTY_APPLY_RESULT, updatedIds: [] };
  }

  const allowedCategoryIds = repo.listCategories
    ? new Set((await repo.listCategories()).map((category) => category.id))
    : undefined;
  const candidates = await repo.listUncategorizedTransactions();

  let scanned = 0;
  let updated = 0;
  const updatedIds: string[] = [];

  for (const tx of candidates) {
    if (!tx || tx.categoryId !== null || tx.status === "archived") {
      continue;
    }
    scanned += 1;
    const match = classifyByHistory(
      {
        merchant: tx.merchant,
        txType: tx.txType,
        ...(allowedCategoryIds ? { allowedCategoryIds } : {}),
      },
      stats,
      options.minConfidence === undefined ? {} : { minConfidence: options.minConfidence },
    );
    if (!match) {
      continue;
    }
    const next: Transaction = {
      ...tx,
      categoryId: match.categoryId,
      updatedAt: now(),
    };
    await repo.updateTransaction(next);
    updated += 1;
    updatedIds.push(tx.id);
  }

  return { scanned, updated, updatedIds };
}
