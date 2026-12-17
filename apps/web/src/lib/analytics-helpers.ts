import type { AnalyticsGranularity, CategoryBreakdownItem, TrendBucket } from "@ledger/core";
import { parseLocalDate, toDateText } from "./date-utils";

/**
 * M3-B 统计看板的零 DOM 纯逻辑层：时间区间解析、环比格式化、圆环弧段与趋势图归一化。
 * 金额一律整型分；不做任何浮点金额运算。
 */

export type AnalyticsPreset = "this_month" | "last_month" | "this_year" | "custom";

export interface AnalyticsRange {
  /** ISO-8601 起（含） */
  from: string;
  /** ISO-8601 止（含） */
  to: string;
  granularity: AnalyticsGranularity;
  label: string;
  /** 本地 YYYY-MM-DD */
  customFrom: string;
  /** 本地 YYYY-MM-DD */
  customTo: string;
  tzOffsetMinutes: number;
  error: string | null;
}


function monthBounds(year: number, month: number): { from: Date; to: Date; fromText: string; toText: string } {
  const from = new Date(year, month - 1, 1, 0, 0, 0, 0);
  const to = new Date(year, month, 0, 23, 59, 59, 999);
  return {
    from,
    to,
    fromText: toDateText(year, month, 1),
    toText: toDateText(to.getFullYear(), to.getMonth() + 1, to.getDate()),
  };
}

function buildRange(
  from: Date,
  to: Date,
  granularity: AnalyticsGranularity,
  label: string,
  now: Date,
  error: string | null,
): AnalyticsRange {
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    granularity,
    label,
    customFrom: toDateText(from.getFullYear(), from.getMonth() + 1, from.getDate()),
    customTo: toDateText(to.getFullYear(), to.getMonth() + 1, to.getDate()),
    tzOffsetMinutes: -now.getTimezoneOffset(),
    error,
  };
}

/** 自定义跨度 <= 62 天用日粒度，否则月粒度（与后端默认一致） */
const DAY_GRANULARITY_MAX_SPAN_DAYS = 62;

export function resolveAnalyticsRange(
  preset: AnalyticsPreset,
  customFrom: string,
  customTo: string,
  now: Date = new Date(),
): AnalyticsRange {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;

  if (preset === "this_month") {
    const bounds = monthBounds(year, month);
    return buildRange(bounds.from, bounds.to, "day", `${year}年${month}月`, now, null);
  }

  if (preset === "last_month") {
    const previous = new Date(year, month - 2, 1);
    const prevYear = previous.getFullYear();
    const prevMonth = previous.getMonth() + 1;
    const bounds = monthBounds(prevYear, prevMonth);
    return buildRange(bounds.from, bounds.to, "day", `${prevYear}年${prevMonth}月`, now, null);
  }

  if (preset === "this_year") {
    const from = new Date(year, 0, 1, 0, 0, 0, 0);
    const to = new Date(year, 11, 31, 23, 59, 59, 999);
    return buildRange(from, to, "month", `${year}年`, now, null);
  }

  const fromParts = parseLocalDate(customFrom);
  const toParts = parseLocalDate(customTo);
  if (fromParts === null || toParts === null) {
    const bounds = monthBounds(year, month);
    return buildRange(bounds.from, bounds.to, "day", `${year}年${month}月`, now, "请输入合法的起止日期（YYYY-MM-DD），已回退到本月");
  }
  const from = new Date(fromParts.year, fromParts.month - 1, fromParts.day, 0, 0, 0, 0);
  const to = new Date(toParts.year, toParts.month - 1, toParts.day, 23, 59, 59, 999);
  if (to.getTime() < from.getTime()) {
    const bounds = monthBounds(year, month);
    return buildRange(bounds.from, bounds.to, "day", `${year}年${month}月`, now, "结束日期不能早于开始日期，已回退到本月");
  }
  const spanDays = (to.getTime() - from.getTime()) / 86_400_000;
  const granularity: AnalyticsGranularity = spanDays <= DAY_GRANULARITY_MAX_SPAN_DAYS ? "day" : "month";
  return buildRange(
    from,
    to,
    granularity,
    `${toDateText(fromParts.year, fromParts.month, fromParts.day)} ~ ${toDateText(toParts.year, toParts.month, toParts.day)}`,
    now,
    null,
  );
}

/** 环比：null / 非有限数 → "—"，0 → "0.0%"，正负带符号 */
export function formatDeltaRatio(ratio: number | null): string {
  if (ratio === null || typeof ratio !== "number" || !Number.isFinite(ratio)) {
    return "—";
  }
  if (ratio === 0) {
    return "0.0%";
  }
  const percent = (Math.abs(ratio) * 100).toFixed(1);
  return `${ratio > 0 ? "+" : "-"}${percent}%`;
}

// ---------------------------------------------------------------- 圆环图

/** 合并尾类的哨兵分类 ID：组件据此禁止下钻 */
export const OTHER_CATEGORY_ID = "__other__";

export const UNCATEGORIZED_COLOR = "#94a3b8";

const FALLBACK_PALETTE: ReadonlyArray<string> = [
  "#f43f5e",
  "#f97316",
  "#eab308",
  "#10b981",
  "#06b6d4",
  "#3b82f6",
  "#8b5cf6",
  "#ec4899",
];

export interface DonutSlice {
  /** React key：真实分类用 categoryId，未分类与合并类用哨兵 */
  key: string;
  categoryId: string | null;
  categoryName: string;
  icon: string;
  color: string;
  amountCents: number;
  count: number;
  /** 0..1 */
  share: number;
  /** 0..1 起始占比（从 12 点方向顺时针） */
  startRatio: number;
  endRatio: number;
  isOther: boolean;
  /** 仅 isOther === true 时填充：被合并的全部尾部分类原始项（供图例展开逐项下钻） */
  children?: CategoryBreakdownItem[];
}

export function buildDonutSlices(
  items: ReadonlyArray<CategoryBreakdownItem>,
  maxSlices = 7,
): DonutSlice[] {
  const positive = items.filter((item) => Number.isFinite(item.amountCents) && item.amountCents > 0);
  if (positive.length === 0) {
    return [];
  }
  const sorted = [...positive].sort((a, b) => b.amountCents - a.amountCents);
  const limit = Math.max(2, maxSlices);

  interface Raw {
    categoryId: string | null;
    categoryName: string;
    icon: string;
    color: string;
    amountCents: number;
    count: number;
    isOther: boolean;
    children?: CategoryBreakdownItem[];
  }

  let raw: Raw[];
  if (sorted.length > limit) {
    const head = sorted.slice(0, limit - 1);
    const tail = sorted.slice(limit - 1);
    raw = [
      ...head.map((item) => ({
        categoryId: item.categoryId,
        categoryName: item.categoryName,
        icon: item.icon,
        color: item.color,
        amountCents: item.amountCents,
        count: item.count,
        isOther: false,
      })),
      {
        categoryId: OTHER_CATEGORY_ID,
        categoryName: "其他分类",
        icon: "🗂️",
        color: "#64748b",
        amountCents: tail.reduce((sum, item) => sum + item.amountCents, 0),
        count: tail.reduce((sum, item) => sum + item.count, 0),
        isOther: true,
        children: [...tail],
      },
    ];
  } else {
    raw = sorted.map((item) => ({
      categoryId: item.categoryId,
      categoryName: item.categoryName,
      icon: item.icon,
      color: item.color,
      amountCents: item.amountCents,
      count: item.count,
      isOther: false,
    }));
  }

  const totalCents = raw.reduce((sum, item) => sum + item.amountCents, 0);
  let cursor = 0;
  return raw.map((item, index) => {
    const share = totalCents > 0 ? item.amountCents / totalCents : 0;
    const startRatio = cursor;
    const endRatio = cursor + share;
    cursor = endRatio;
    const color =
      item.isOther
        ? item.color
        : item.categoryId === null
          ? UNCATEGORIZED_COLOR
          : item.color.trim() !== ""
            ? item.color
            : (FALLBACK_PALETTE[index % FALLBACK_PALETTE.length] ?? "#64748b");
    return {
      key: item.categoryId ?? "__uncategorized__",
      categoryId: item.categoryId,
      categoryName: item.categoryName,
      icon: item.icon,
      color,
      amountCents: item.amountCents,
      count: item.count,
      share,
      startRatio,
      endRatio,
      isOther: item.isOther,
      ...(item.children ? { children: item.children } : {}),
    };
  });
}

// ---------------------------------------------------------------- 趋势图

export interface TrendPoint {
  bucket: string;
  label: string;
  expenseCents: number;
  incomeCents: number;
  refundCents: number;
  netCents: number;
  count: number;
  /** 0..1 */
  expenseRatio: number;
  incomeRatio: number;
}

export interface TrendLayout {
  points: TrendPoint[];
  maxCents: number;
  /** 需要绘制 X 轴刻度的桶索引（首尾必含） */
  tickIndices: number[];
}

const MAX_TICKS = 12;

function bucketLabel(bucket: string, granularity: AnalyticsGranularity, baseYear: number): string {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(bucket);
  if (match === null) {
    return bucket;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (granularity === "day" && match[3] !== undefined) {
    return `${month}/${Number(match[3])}`;
  }
  return year === baseYear ? `${month}月` : `${String(year).slice(2)}/${month}`;
}

function clampRatio(value: number, max: number): number {
  if (!Number.isFinite(value) || max <= 0) {
    return 0;
  }
  return Math.min(1, Math.max(0, value / max));
}

export function buildTrendLayout(
  buckets: ReadonlyArray<TrendBucket>,
  granularity: AnalyticsGranularity,
): TrendLayout {
  const baseYear = (() => {
    const match = /^(\d{4})-/.exec(buckets[0]?.bucket ?? "");
    return match === null ? Number.NaN : Number(match[1]);
  })();

  let maxCents = 100;
  for (const bucket of buckets) {
    maxCents = Math.max(maxCents, Math.abs(bucket.expenseCents), Math.abs(bucket.incomeCents));
  }

  const points: TrendPoint[] = buckets.map((bucket) => ({
    bucket: bucket.bucket,
    label: bucketLabel(bucket.bucket, granularity, baseYear),
    expenseCents: bucket.expenseCents,
    incomeCents: bucket.incomeCents,
    refundCents: bucket.refundCents,
    netCents: bucket.netCents,
    count: bucket.count,
    expenseRatio: clampRatio(bucket.expenseCents, maxCents),
    incomeRatio: clampRatio(bucket.incomeCents, maxCents),
  }));

  const count = points.length;
  let tickIndices: number[];
  if (count <= MAX_TICKS) {
    tickIndices = points.map((_, index) => index);
  } else {
    const target = 7;
    const step = (count - 1) / (target - 1);
    const picked = new Set<number>();
    for (let i = 0; i < target; i += 1) {
      picked.add(Math.round(i * step));
    }
    picked.add(0);
    picked.add(count - 1);
    tickIndices = [...picked].sort((a, b) => a - b);
  }

  return { points, maxCents, tickIndices };
}

/**
 * 解析趋势图当前应高亮的桶索引。
 * - selectedBucket 为 null → 默认落在「最后一个有交易的桶」（全空时落在最后一桶）
 * - selectedBucket 不在当前 points 内（切换区间后残留的旧选中态）→ 视为未命中，回退到默认索引，
 *   绝不能落到索引 0（否则切换区间后会错误停在首日）
 */
export function resolveActiveTrendIndex(
  points: ReadonlyArray<{ bucket: string; count: number }>,
  selectedBucket: string | null,
): number {
  let fallbackIndex = points.length - 1;
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const point = points[index];
    if (point !== undefined && point.count > 0) {
      fallbackIndex = index;
      break;
    }
  }
  if (selectedBucket === null) {
    return fallbackIndex;
  }
  const matchedIndex = points.findIndex((point) => point.bucket === selectedBucket);
  return matchedIndex >= 0 ? matchedIndex : fallbackIndex;
}
