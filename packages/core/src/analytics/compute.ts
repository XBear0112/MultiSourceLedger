import type { Category, Transaction } from "../domain/transaction.ts";
import type {
  AnalyticsComparison,
  AnalyticsGranularity,
  AnalyticsReport,
  AnalyticsSummary,
  CategoryBreakdownItem,
  LargeExpenseItem,
  MerchantRankItem,
  TrendBucket,
} from "./types.ts";

const DAY_MS = 86_400_000;
const UNCLASSIFIED_NAME = "未分类";
const EMPTY_MERCHANT = "（未填写商户）";
const TOP_LIMIT = 10;

export interface ComputeAnalyticsInput {
  from: string;
  to: string;
  granularity: AnalyticsGranularity;
  tzOffsetMinutes: number;
  transactions: ReadonlyArray<Transaction>;
  previousTransactions: ReadonlyArray<Transaction>;
  categories: ReadonlyArray<Category>;
}

/** 上期等长区间：与本期零重叠（prevTo = from - 1ms）。 */
export function computePreviousRange(fromIso: string, toIso: string): { from: string; to: string } {
  const fromMs = Date.parse(fromIso);
  const toMs = Date.parse(toIso);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs < fromMs) {
    throw new RangeError("from/to must be valid ISO-8601 timestamps with to >= from");
  }
  const durationMs = toMs - fromMs;
  const prevToMs = fromMs - 1;
  const prevFromMs = prevToMs - durationMs;
  return { from: new Date(prevFromMs).toISOString(), to: new Date(prevToMs).toISOString() };
}

function isCounted(tx: Transaction): boolean {
  return tx.status !== "archived" && tx.txType !== "transfer";
}

function localParts(iso: string, tzOffsetMinutes: number): { year: number; month: number; day: number } | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    return null;
  }
  const d = new Date(ms + tzOffsetMinutes * 60_000);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function dayKey(parts: { year: number; month: number; day: number }): string {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

function monthKey(parts: { year: number; month: number; day: number }): string {
  return `${parts.year}-${pad2(parts.month)}`;
}

function localDayStartMs(iso: string, tzOffsetMinutes: number): number {
  const parts = localParts(iso, tzOffsetMinutes);
  if (!parts) {
    throw new RangeError("from/to must be valid ISO-8601 timestamps");
  }
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

function computeDayCount(from: string, to: string, tzOffsetMinutes: number): number {
  const start = localDayStartMs(from, tzOffsetMinutes);
  const end = localDayStartMs(to, tzOffsetMinutes);
  if (end < start) {
    return 1;
  }
  return Math.floor((end - start) / DAY_MS) + 1;
}

function summarize(transactions: ReadonlyArray<Transaction>, dayCount: number): AnalyticsSummary {
  let expenseCents = 0;
  let incomeCents = 0;
  let refundCents = 0;
  let includedCount = 0;
  for (const tx of transactions) {
    if (!isCounted(tx)) {
      continue;
    }
    includedCount += 1;
    if (tx.txType === "expense") {
      expenseCents += tx.amountCents;
    } else if (tx.txType === "income") {
      incomeCents += tx.amountCents;
    } else if (tx.txType === "refund") {
      refundCents += tx.amountCents;
    }
  }
  const safeDays = dayCount > 0 ? dayCount : 1;
  return {
    expenseCents,
    incomeCents,
    refundCents,
    netCents: incomeCents - expenseCents + refundCents,
    includedCount,
    dailyAvgExpenseCents: Math.round(expenseCents / safeDays),
  };
}

function resolveTopCategory(
  categoryId: string | null,
  byId: ReadonlyMap<string, Category>,
): { top: Category | null; chain: string[] } {
  if (!categoryId) {
    return { top: null, chain: [] };
  }
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: Category | undefined = byId.get(categoryId);
  let top: Category | null = null;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.push(current.id);
    top = current;
    if (!current.parentId) {
      break;
    }
    const parent: Category | undefined = byId.get(current.parentId);
    if (!parent || seen.has(parent.id)) {
      break;
    }
    current = parent;
  }
  return { top, chain };
}

function buildCategoryBreakdown(
  transactions: ReadonlyArray<Transaction>,
  categories: ReadonlyArray<Category>,
  totalExpenseCents: number,
): CategoryBreakdownItem[] {
  const byId = new Map<string, Category>(categories.map((category) => [category.id, category]));
  const acc = new Map<string, CategoryBreakdownItem & { subSet: Set<string> }>();

  for (const tx of transactions) {
    if (!isCounted(tx) || tx.txType !== "expense") {
      continue;
    }
    const { top, chain } = resolveTopCategory(tx.categoryId, byId);
    const key = top ? top.id : "__uncategorized__";
    let item = acc.get(key);
    if (!item) {
      item = {
        categoryId: top ? top.id : null,
        categoryName: top ? top.name : UNCLASSIFIED_NAME,
        icon: top ? top.icon : "",
        color: top ? top.color : "",
        amountCents: 0,
        count: 0,
        share: 0,
        subcategoryIds: [],
        subSet: new Set<string>(),
      };
      acc.set(key, item);
    }
    item.amountCents += tx.amountCents;
    item.count += 1;
    if (tx.categoryId && chain.length > 1) {
      for (const id of chain.slice(0, -1)) {
        item.subSet.add(id);
      }
    }
  }

  const items = Array.from(acc.values()).map((item) => ({
    categoryId: item.categoryId,
    categoryName: item.categoryName,
    icon: item.icon,
    color: item.color,
    amountCents: item.amountCents,
    count: item.count,
    share: totalExpenseCents > 0 ? item.amountCents / totalExpenseCents : 0,
    subcategoryIds: Array.from(item.subSet).sort(),
  }));

  items.sort((a, b) =>
    b.amountCents === a.amountCents ? b.count - a.count : b.amountCents - a.amountCents,
  );
  return items;
}

function buildTrend(
  transactions: ReadonlyArray<Transaction>,
  from: string,
  to: string,
  granularity: AnalyticsGranularity,
  tzOffsetMinutes: number,
): TrendBucket[] {
  const buckets = new Map<string, TrendBucket>();
  const startParts = localParts(from, tzOffsetMinutes);
  const endParts = localParts(to, tzOffsetMinutes);
  if (!startParts || !endParts) {
    return [];
  }

  if (granularity === "day") {
    let cursor = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
    const end = Date.UTC(endParts.year, endParts.month - 1, endParts.day);
    while (cursor <= end) {
      const d = new Date(cursor);
      const key = dayKey({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() });
      buckets.set(key, { bucket: key, expenseCents: 0, incomeCents: 0, refundCents: 0, netCents: 0, count: 0 });
      cursor += DAY_MS;
    }
  } else {
    let year = startParts.year;
    let month = startParts.month;
    while (year < endParts.year || (year === endParts.year && month <= endParts.month)) {
      const key = `${year}-${pad2(month)}`;
      buckets.set(key, { bucket: key, expenseCents: 0, incomeCents: 0, refundCents: 0, netCents: 0, count: 0 });
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
  }

  for (const tx of transactions) {
    if (!isCounted(tx)) {
      continue;
    }
    const parts = localParts(tx.occurredAt, tzOffsetMinutes);
    if (!parts) {
      continue;
    }
    const key = granularity === "day" ? dayKey(parts) : monthKey(parts);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { bucket: key, expenseCents: 0, incomeCents: 0, refundCents: 0, netCents: 0, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (tx.txType === "expense") {
      bucket.expenseCents += tx.amountCents;
    } else if (tx.txType === "income") {
      bucket.incomeCents += tx.amountCents;
    } else if (tx.txType === "refund") {
      bucket.refundCents += tx.amountCents;
    }
    bucket.netCents = bucket.incomeCents - bucket.expenseCents + bucket.refundCents;
  }

  return Array.from(buckets.values()).sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0));
}

function buildTopMerchants(transactions: ReadonlyArray<Transaction>): MerchantRankItem[] {
  const acc = new Map<string, MerchantRankItem>();
  for (const tx of transactions) {
    if (!isCounted(tx) || tx.txType !== "expense") {
      continue;
    }
    const merchant = tx.merchant && tx.merchant.trim() ? tx.merchant : EMPTY_MERCHANT;
    const item = acc.get(merchant) ?? { merchant, amountCents: 0, count: 0 };
    item.amountCents += tx.amountCents;
    item.count += 1;
    acc.set(merchant, item);
  }
  return Array.from(acc.values())
    .sort((a, b) => (b.count === a.count ? b.amountCents - a.amountCents : b.count - a.count))
    .slice(0, TOP_LIMIT);
}

function buildLargeExpenses(
  transactions: ReadonlyArray<Transaction>,
  categories: ReadonlyArray<Category>,
): LargeExpenseItem[] {
  const byId = new Map<string, Category>(categories.map((category) => [category.id, category]));
  return transactions
    .filter((tx) => isCounted(tx) && tx.txType === "expense")
    .map((tx) => ({
      id: tx.id,
      occurredAt: tx.occurredAt,
      merchant: tx.merchant,
      amountCents: tx.amountCents,
      categoryId: tx.categoryId,
      categoryName: tx.categoryId ? byId.get(tx.categoryId)?.name ?? UNCLASSIFIED_NAME : UNCLASSIFIED_NAME,
      accountId: tx.accountId,
      sourceType: tx.sourceType,
      note: tx.note,
    }))
    .sort((a, b) => {
      if (b.amountCents !== a.amountCents) {
        return b.amountCents - a.amountCents;
      }
      return Date.parse(b.occurredAt) - Date.parse(a.occurredAt);
    })
    .slice(0, TOP_LIMIT);
}

export function computeAnalyticsReport(input: ComputeAnalyticsInput): AnalyticsReport {
  const { from, to, granularity, tzOffsetMinutes } = input;
  const dayCount = computeDayCount(from, to, tzOffsetMinutes);
  const summary = summarize(input.transactions, dayCount);
  const previousRange = computePreviousRange(from, to);
  const previous = summarize(input.previousTransactions, dayCount);

  const comparison: AnalyticsComparison = {
    previousFrom: previousRange.from,
    previousTo: previousRange.to,
    previous,
    expenseDeltaCents: summary.expenseCents - previous.expenseCents,
    expenseDeltaRatio:
      previous.expenseCents === 0
        ? null
        : (summary.expenseCents - previous.expenseCents) / previous.expenseCents,
    incomeDeltaCents: summary.incomeCents - previous.incomeCents,
    incomeDeltaRatio:
      previous.incomeCents === 0
        ? null
        : (summary.incomeCents - previous.incomeCents) / previous.incomeCents,
    netDeltaCents: summary.netCents - previous.netCents,
  };

  return {
    range: { from, to, granularity, tzOffsetMinutes, dayCount },
    summary,
    comparison,
    categoryBreakdown: buildCategoryBreakdown(input.transactions, input.categories, summary.expenseCents),
    trend: buildTrend(input.transactions, from, to, granularity, tzOffsetMinutes),
    topMerchants: buildTopMerchants(input.transactions),
    largeExpenses: buildLargeExpenses(input.transactions, input.categories),
  };
}
