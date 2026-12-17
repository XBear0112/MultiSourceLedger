import { describe, expect, it } from "vitest";
import type { CategoryBreakdownItem, TrendBucket } from "@ledger/core";
import { buildTransactionQueryString } from "../../apps/web/src/lib/api.ts";
import {
  OTHER_CATEGORY_ID,
  UNCATEGORIZED_COLOR,
  buildDonutSlices,
  buildTrendLayout,
  formatDeltaRatio,
  resolveActiveTrendIndex,
  resolveAnalyticsRange,
} from "../../apps/web/src/lib/analytics-helpers.ts";
import {
  DEFAULT_TRANSACTIONS_FILTER,
  UNCATEGORIZED_TOKEN,
  toTransactionQueryFilter,
  type TransactionsFilterState,
} from "../../apps/web/src/lib/transactions-filter.ts";

const PAGING = { limit: 50, offset: 0 };
const NOW = new Date(2026, 0, 15, 12, 0, 0, 0);

function makeItem(overrides: Partial<CategoryBreakdownItem>): CategoryBreakdownItem {
  return {
    categoryId: "cat-1",
    categoryName: "餐饮",
    icon: "🍜",
    color: "",
    amountCents: 1000,
    count: 1,
    share: 0,
    subcategoryIds: [],
    ...overrides,
  };
}

function makeBucket(bucket: string, expenseCents = 0, incomeCents = 0): TrendBucket {
  return { bucket, expenseCents, incomeCents, refundCents: 0, netCents: incomeCents - expenseCents, count: 1 };
}

describe("resolveAnalyticsRange", () => {
  it("本月：1 日 00:00:00.000 ~ 月末 23:59:59.999，日粒度", () => {
    const range = resolveAnalyticsRange("this_month", "", "", NOW);
    expect(range.granularity).toBe("day");
    expect(range.label).toBe("2026年1月");
    expect(range.error).toBeNull();
    expect(new Date(range.from).getDate()).toBe(1);
    expect(new Date(range.to).getMonth()).toBe(0);
    expect(new Date(range.to).getDate()).toBe(31);
  });

  it("上月：1 月的上月是去年 12 月（跨年）", () => {
    const range = resolveAnalyticsRange("last_month", "", "", NOW);
    expect(range.label).toBe("2025年12月");
    expect(range.granularity).toBe("day");
    expect(new Date(range.from).getFullYear()).toBe(2025);
    expect(new Date(range.from).getMonth()).toBe(11);
  });

  it("本年：月粒度", () => {
    const range = resolveAnalyticsRange("this_year", "", "", NOW);
    expect(range.granularity).toBe("month");
    expect(range.label).toBe("2026年");
    expect(range.customFrom).toBe("2026-01-01");
    expect(range.customTo).toBe("2026-12-31");
  });

  it("自定义短区间自动日粒度，长区间自动月粒度", () => {
    const short = resolveAnalyticsRange("custom", "2026-01-01", "2026-01-31", NOW);
    expect(short.error).toBeNull();
    expect(short.granularity).toBe("day");
    const long = resolveAnalyticsRange("custom", "2026-01-01", "2026-06-30", NOW);
    expect(long.error).toBeNull();
    expect(long.granularity).toBe("month");
  });

  it("非法日期与 to < from 一律回退本月并给出 error", () => {
    const invalid = resolveAnalyticsRange("custom", "2026-02-31", "2026-03-01", NOW);
    expect(invalid.error).not.toBeNull();
    expect(invalid.label).toBe("2026年1月");
    const reversed = resolveAnalyticsRange("custom", "2026-03-10", "2026-03-01", NOW);
    expect(reversed.error).not.toBeNull();
    expect(reversed.label).toBe("2026年1月");
  });
});

describe("formatDeltaRatio", () => {
  it("null / 0 / 正负百分比", () => {
    expect(formatDeltaRatio(null)).toBe("—");
    expect(formatDeltaRatio(Number.NaN)).toBe("—");
    expect(formatDeltaRatio(0)).toBe("0.0%");
    expect(formatDeltaRatio(0.125)).toBe("+12.5%");
    expect(formatDeltaRatio(-0.083)).toBe("-8.3%");
  });
});

describe("buildDonutSlices", () => {
  it("空数组返回空", () => {
    expect(buildDonutSlices([])).toEqual([]);
    expect(buildDonutSlices([makeItem({ amountCents: 0 })])).toEqual([]);
  });

  it("单一 100% 分类：share=1 且路径不退化", () => {
    const slices = buildDonutSlices([makeItem({ amountCents: 5000 })]);
    expect(slices).toHaveLength(1);
    expect(slices[0].share).toBe(1);
    expect(slices[0].startRatio).toBe(0);
    expect(slices[0].endRatio).toBe(1);
    // 满圆断言：share === 1 且起止占比完整覆盖 0..1（stroke-dasharray 方案无需 SVG 路径）
    expect(slices[0].share).toBe(1);
    expect(slices[0].startRatio).toBe(0);
    expect(slices[0].endRatio).toBe(1);
  });

  it("超过 7 个分类合并为「其他分类」", () => {
    const items = Array.from({ length: 10 }, (_, index) =>
      makeItem({ categoryId: `cat-${index}`, categoryName: `分类${index}`, amountCents: 1000 - index * 10 }),
    );
    const slices = buildDonutSlices(items);
    expect(slices).toHaveLength(7);
    const last = slices[slices.length - 1];
    expect(last.isOther).toBe(true);
    expect(last.categoryId).toBe(OTHER_CATEGORY_ID);
    expect(last.categoryName).toBe("其他分类");
    const total = items.reduce((sum, item) => sum + item.amountCents, 0);
    expect(slices.reduce((sum, slice) => sum + slice.amountCents, 0)).toBe(total);
  });

  it("超过 7 个分类时 other.children 完整保留全部尾部分类且金额总和一致", () => {
    const items = Array.from({ length: 10 }, (_, index) =>
      makeItem({
        categoryId: `cat-${index}`,
        categoryName: `分类${index}`,
        amountCents: 1000 - index * 10,
      }),
    );
    const slices = buildDonutSlices(items);
    const other = slices[slices.length - 1];
    expect(other.isOther).toBe(true);
    // 第 7 名以后共 10 - 6 = 4 项，全部保留在 children
    expect(other.children).toBeDefined();
    expect(other.children).toHaveLength(4);
    expect(other.children?.map((child) => child.categoryId)).toEqual([
      "cat-6",
      "cat-7",
      "cat-8",
      "cat-9",
    ]);
    const childrenSum = (other.children ?? []).reduce((sum, child) => sum + child.amountCents, 0);
    expect(childrenSum).toBe(other.amountCents);
    // 尾部每个真实分类都可下钻：不得出现哨兵 ID
    expect((other.children ?? []).every((child) => child.categoryId !== OTHER_CATEGORY_ID)).toBe(true);
  });

  it("未分类使用中性灰", () => {
    const slices = buildDonutSlices([makeItem({ categoryId: null, categoryName: "未分类", color: "#ff0000" })]);
    expect(slices[0].color).toBe(UNCATEGORIZED_COLOR);
  });
});

describe("buildTrendLayout", () => {
  it("全 0 桶不产生 NaN / 除零", () => {
    const layout = buildTrendLayout([makeBucket("2026-01-01"), makeBucket("2026-01-02")], "day");
    expect(layout.maxCents).toBe(100);
    for (const point of layout.points) {
      expect(Number.isNaN(point.expenseRatio)).toBe(false);
      expect(point.expenseRatio).toBe(0);
      expect(point.incomeRatio).toBe(0);
    }
  });

  it("31 天抽稀标签含首尾且不重叠", () => {
    const buckets = Array.from({ length: 31 }, (_, index) =>
      makeBucket(`2026-01-${String(index + 1).padStart(2, "0")}`, 100),
    );
    const layout = buildTrendLayout(buckets, "day");
    expect(layout.tickIndices[0]).toBe(0);
    expect(layout.tickIndices[layout.tickIndices.length - 1]).toBe(30);
    expect(layout.tickIndices.length).toBeLessThanOrEqual(12);
    expect(new Set(layout.tickIndices).size).toBe(layout.tickIndices.length);
    expect(layout.points[0].label).toBe("1/1");
  });

  it("12 个月全部显示刻度", () => {
    const buckets = Array.from({ length: 12 }, (_, index) =>
      makeBucket(`2026-${String(index + 1).padStart(2, "0")}`, 100),
    );
    const layout = buildTrendLayout(buckets, "month");
    expect(layout.tickIndices).toHaveLength(12);
    expect(layout.points[0].label).toBe("1月");
  });
});

describe("下钻查询参数", () => {
  it("buildTransactionQueryString 编码 includeSubcategories", () => {
    expect(buildTransactionQueryString({ categoryId: "cat-1", includeSubcategories: true })).toContain(
      "includeSubcategories=true",
    );
    expect(buildTransactionQueryString({ includeSubcategories: false })).toContain(
      "includeSubcategories=false",
    );
  });

  it("未分类筛选绝不同时下发 includeSubcategories", () => {
    const state: TransactionsFilterState = {
      ...DEFAULT_TRANSACTIONS_FILTER,
      categoryFilter: UNCATEGORIZED_TOKEN,
      includeSubcategories: true,
    };
    const filter = toTransactionQueryFilter(state, PAGING, NOW);
    expect(filter.uncategorizedOnly).toBe(true);
    expect(filter.includeSubcategories).toBeUndefined();
    expect(filter.categoryId).toBeUndefined();

    const drill = toTransactionQueryFilter(
      { ...DEFAULT_TRANSACTIONS_FILTER, categoryFilter: "cat-1", includeSubcategories: true },
      PAGING,
      NOW,
    );
    expect(drill.categoryId).toBe("cat-1");
    expect(drill.includeSubcategories).toBe(true);
  });
});

describe("下钻排除已归档口径", () => {
  it("status 为空且 excludeArchived 为 true 时下发 excludeArchived", () => {
    const filter = toTransactionQueryFilter(
      { ...DEFAULT_TRANSACTIONS_FILTER, excludeArchived: true },
      PAGING,
      NOW,
    );
    expect(filter.excludeArchived).toBe(true);
    expect(filter.status).toBeUndefined();
  });

  it("显式指定 status 时绝不下发 excludeArchived（避免互相矛盾）", () => {
    const filter = toTransactionQueryFilter(
      { ...DEFAULT_TRANSACTIONS_FILTER, status: "archived", excludeArchived: true },
      PAGING,
      NOW,
    );
    expect(filter.status).toBe("archived");
    expect(filter.excludeArchived).toBeUndefined();
  });

  it("buildTransactionQueryString 正确编码 excludeArchived", () => {
    expect(buildTransactionQueryString({ categoryId: "cat-1", excludeArchived: true })).toContain(
      "excludeArchived=true",
    );
    expect(buildTransactionQueryString({ excludeArchived: false })).toContain(
      "excludeArchived=false",
    );
  });
});

describe("resolveActiveTrendIndex", () => {
  const points = [
    { bucket: "2026-11-01", count: 2 },
    { bucket: "2026-11-02", count: 0 },
    { bucket: "2026-11-03", count: 5 },
    { bucket: "2026-11-04", count: 0 },
  ];

  it("未选中时落在最后一个有交易的桶", () => {
    expect(resolveActiveTrendIndex(points, null)).toBe(2);
  });

  it("命中时返回该桶索引", () => {
    expect(resolveActiveTrendIndex(points, "2026-11-01")).toBe(0);
  });

  it("切换区间后残留的旧选中态未命中时回退默认，而不是索引 0", () => {
    // 复现：先在「本月」选中 2026-12-10，再切到「上月」（points 只含 11 月）
    expect(resolveActiveTrendIndex(points, "2026-12-10")).toBe(2);
  });

  it("全空桶时落在最后一桶", () => {
    const empty = [
      { bucket: "2026-11-01", count: 0 },
      { bucket: "2026-11-02", count: 0 },
    ];
    expect(resolveActiveTrendIndex(empty, "2026-12-10")).toBe(1);
    expect(resolveActiveTrendIndex(empty, null)).toBe(1);
  });
});
