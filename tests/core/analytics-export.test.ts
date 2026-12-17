import { describe, expect, it } from "vitest";
import type { Account, Category, Transaction } from "@ledger/core";
import {
  computeAnalyticsReport,
  computePreviousRange,
  escapeCsvCell,
  serializeTransactionsCsv,
} from "@ledger/core";

function tx(overrides: Partial<Transaction> & { id: string; sourceHash: string }): Transaction {
  return {
    sourceType: "wechat_csv",
    sourceRef: null,
    occurredAt: "2026-01-05T10:00:00.000Z",
    amountCents: 1000,
    currency: "CNY",
    direction: "out",
    txType: "expense",
    status: "confirmed",
    accountId: null,
    categoryId: null,
    merchant: "商户A",
    note: "",
    rawPayload: null,
    importBatchId: null,
    createdAt: "2026-01-05T10:00:00.000Z",
    updatedAt: "2026-01-05T10:00:00.000Z",
    mergedSources: [],
    possibleDuplicateIds: [],
    ...overrides,
  };
}

function category(overrides: Partial<Category> & { id: string }): Category {
  return {
    parentId: null,
    name: overrides.id,
    txType: "expense",
    icon: "🍜",
    color: "#ff0000",
    sortOrder: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("computePreviousRange", () => {
  it("返回与本期等长且零重叠的上期区间", () => {
    const range = computePreviousRange("2026-01-10T00:00:00.000Z", "2026-01-11T00:00:00.000Z");
    expect(range.to).toBe("2026-01-09T23:59:59.999Z");
    expect(range.from).toBe("2026-01-08T23:59:59.999Z");
  });

  it("非法时间或 to < from 抛 RangeError", () => {
    expect(() => computePreviousRange("nope", "2026-01-11T00:00:00.000Z")).toThrow(RangeError);
    expect(() => computePreviousRange("2026-01-11T00:00:00.000Z", "2026-01-10T00:00:00.000Z")).toThrow(
      RangeError,
    );
  });
});

describe("computeAnalyticsReport", () => {
  const categories: Category[] = [
    category({ id: "food", name: "餐饮" }),
    category({ id: "food-sub", name: "午餐", parentId: "food" }),
    category({ id: "cycle-a", name: "A", parentId: "cycle-b" }),
    category({ id: "cycle-b", name: "B", parentId: "cycle-a" }),
  ];

  it("排除 archived/transfer，refund 单列并计算 netCents 与日均", () => {
    const report = computeAnalyticsReport({
      from: "2026-01-05T00:00:00.000Z",
      to: "2026-01-06T23:59:59.999Z",
      granularity: "day",
      tzOffsetMinutes: 480,
      transactions: [
        tx({ id: "1", sourceHash: "h1", amountCents: 1000 }),
        tx({ id: "2", sourceHash: "h2", txType: "income", direction: "in", amountCents: 5000 }),
        tx({ id: "3", sourceHash: "h3", txType: "refund", direction: "in", amountCents: 200 }),
        tx({ id: "4", sourceHash: "h4", status: "archived", amountCents: 9999 }),
        tx({ id: "5", sourceHash: "h5", txType: "transfer", amountCents: 8888 }),
      ],
      previousTransactions: [],
      categories,
    });

    expect(report.summary.expenseCents).toBe(1000);
    expect(report.summary.incomeCents).toBe(5000);
    expect(report.summary.refundCents).toBe(200);
    expect(report.summary.netCents).toBe(4200);
    expect(report.summary.includedCount).toBe(3);
    // tzOffsetMinutes=480：from 本地 01-05 08:00，to 本地 01-07 07:59:59 → 覆盖 3 个自然日
    expect(report.range.dayCount).toBe(3);
    expect(report.summary.dailyAvgExpenseCents).toBe(333);
    expect(report.comparison.expenseDeltaRatio).toBeNull();
    expect(report.comparison.incomeDeltaRatio).toBeNull();
    expect(report.comparison.expenseDeltaCents).toBe(1000);
  });

  it("二级分类归并到一级、未分类与环保护", () => {
    const report = computeAnalyticsReport({
      from: "2026-01-05T00:00:00.000Z",
      to: "2026-01-05T23:59:59.999Z",
      granularity: "day",
      tzOffsetMinutes: 480,
      transactions: [
        tx({ id: "1", sourceHash: "h1", categoryId: "food-sub", amountCents: 3000 }),
        tx({ id: "2", sourceHash: "h2", categoryId: "food", amountCents: 1000 }),
        tx({ id: "3", sourceHash: "h3", categoryId: null, amountCents: 500 }),
        tx({ id: "4", sourceHash: "h4", categoryId: "cycle-a", amountCents: 100 }),
        tx({ id: "5", sourceHash: "h5", categoryId: "missing", amountCents: 200 }),
      ],
      previousTransactions: [],
      categories,
    });

    const food = report.categoryBreakdown.find((item) => item.categoryId === "food");
    expect(food?.amountCents).toBe(4000);
    expect(food?.count).toBe(2);
    expect(food?.subcategoryIds).toEqual(["food-sub"]);
    expect(food?.share).toBeCloseTo(4000 / 4800, 10);

    const uncategorized = report.categoryBreakdown.find((item) => item.categoryId === null);
    expect(uncategorized?.amountCents).toBe(700);
    expect(report.categoryBreakdown[0]?.categoryId).toBe("food");
  });

  it("跨时区按 tzOffsetMinutes 连续补齐本地日桶", () => {
    const report = computeAnalyticsReport({
      from: "2026-01-05T00:00:00.000Z",
      to: "2026-01-07T23:59:59.999Z",
      granularity: "day",
      tzOffsetMinutes: 480,
      transactions: [
        tx({ id: "1", sourceHash: "h1", occurredAt: "2026-01-05T20:00:00.000Z", amountCents: 100 }),
        tx({ id: "2", sourceHash: "h2", occurredAt: "2026-01-06T02:00:00+08:00", amountCents: 200 }),
      ],
      previousTransactions: [],
      categories,
    });

    expect(report.trend.map((bucket) => bucket.bucket)).toEqual([
      "2026-01-05",
      "2026-01-06",
      "2026-01-07",
      "2026-01-08",
    ]);
    // 2026-01-05T20:00Z 与 2026-01-06T02:00+08:00 折算到 +08:00 后同属本地 01-06
    expect(report.trend[0]?.expenseCents).toBe(0);
    expect(report.trend[1]?.expenseCents).toBe(300);
    expect(report.trend[1]?.count).toBe(2);
    expect(report.trend[2]?.expenseCents).toBe(0);
    expect(report.trend[3]?.count).toBe(0);
  });

  it("高频商户与大额消费排序", () => {
    const report = computeAnalyticsReport({
      from: "2026-01-05T00:00:00.000Z",
      to: "2026-01-05T23:59:59.999Z",
      granularity: "day",
      tzOffsetMinutes: 480,
      transactions: [
        tx({ id: "1", sourceHash: "h1", merchant: "星巴克", amountCents: 3000 }),
        tx({ id: "2", sourceHash: "h2", merchant: "星巴克", amountCents: 3000 }),
        tx({ id: "3", sourceHash: "h3", merchant: "", amountCents: 9000 }),
      ],
      previousTransactions: [],
      categories,
    });

    expect(report.topMerchants[0]).toEqual({ merchant: "星巴克", amountCents: 6000, count: 2 });
    expect(report.topMerchants[1]?.merchant).toBe("（未填写商户）");
    expect(report.largeExpenses[0]?.id).toBe("3");
    expect(report.largeExpenses[0]?.categoryName).toBe("未分类");
  });
});

describe("CSV 导出", () => {
  const accounts: Account[] = [
    {
      id: "acc1",
      name: "招商银行",
      kind: "debit_card",
      institution: "CMB",
      last4: "1234",
      isArchived: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ];

  it("escapeCsvCell 防公式注入并转义逗号与引号", () => {
    expect(escapeCsvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(escapeCsvCell("+1")).toBe("'+1");
    expect(escapeCsvCell("-1")).toBe("'-1");
    expect(escapeCsvCell("@cmd")).toBe("'@cmd");
    expect(escapeCsvCell("  =1")).toBe("'  =1");
    expect(escapeCsvCell("a,b")).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell("plain")).toBe("plain");
  });

  it("含 UTF-8 BOM、CRLF、整数分金额与一二级分类拆分", () => {
    const csv = serializeTransactionsCsv(
      [
        tx({ id: "1", sourceHash: "h1", categoryId: "food-sub", accountId: "acc1", amountCents: 1234 }),
        tx({ id: "2", sourceHash: "h2", categoryId: "food", amountCents: 5 }),
        tx({ id: "3", sourceHash: "h3", categoryId: null, merchant: "=EVIL()", amountCents: 100 }),
      ],
      [category({ id: "food", name: "餐饮" }), category({ id: "food-sub", name: "午餐", parentId: "food" })],
      accounts,
    );

    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv.includes("\r\n")).toBe(true);
    const lines = csv.slice(1).split("\r\n");
    expect(lines[0]).toContain("发生时间,商户,交易类型,方向,金额(元),币种,一级分类,二级分类,账户,来源,状态,官方单号,备注");
    expect(lines[1]).toContain("餐饮,午餐,招商银行");
    expect(lines[1]).toContain("12.34");
    expect(lines[2]).toContain("餐饮,,");
    expect(lines[2]).toContain("0.05");
    expect(lines[3]).toContain("'=EVIL()");
    expect(lines[3]).toContain(",,");
  });
});
