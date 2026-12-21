import { describe, expect, it } from "vitest";
import {
  applyHistoryToUncategorized,
  bigramDiceSimilarity,
  classifyByHistory,
  normalizeMerchantCore,
  normalizeMerchantExact,
  summarizeLearnedMerchantPatterns,
  type LedgerRepository,
  type MerchantCategoryStat,
  type Transaction,
} from "../../packages/core/src/index.ts";

function stat(overrides: Partial<MerchantCategoryStat>): MerchantCategoryStat {
  return {
    merchant: "瑞幸咖啡",
    categoryId: "cat_drink",
    txType: "expense",
    count: 1,
    lastOccurredAt: "2026-12-10T09:00:00+08:00",
    ...overrides,
  };
}

function makeTx(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: "tx_1",
    sourceHash: "hash_1",
    sourceType: "wechat_csv",
    sourceRef: null,
    occurredAt: "2026-12-15T09:00:00+08:00",
    amountCents: 1880,
    currency: "CNY",
    direction: "out",
    txType: "expense",
    status: "confirmed",
    accountId: null,
    categoryId: null,
    merchant: "瑞幸咖啡（新分店）",
    note: "",
    rawPayload: null,
    importBatchId: null,
    createdAt: "2026-12-15T09:00:00.000Z",
    updatedAt: "2026-12-15T09:00:00.000Z",
    ...overrides,
  };
}

describe("商户归一化与相似度", () => {
  it("normalizeMerchantExact 处理繁简、大小写与多余空白", () => {
    expect(normalizeMerchantExact("  Starbucks  Coffee  ")).toBe("starbucks coffee");
    expect(normalizeMerchantExact("招商銀行 信用卡")).toBe("招商银行 信用卡");
  });

  it("normalizeMerchantCore 剥离括号分店与尾部门店后缀，保留核心名称", () => {
    expect(normalizeMerchantCore("瑞幸咖啡（科技园店）")).toBe("瑞幸咖啡");
    expect(normalizeMerchantCore("瑞幸咖啡(南山分店)")).toBe("瑞幸咖啡");
    expect(normalizeMerchantCore("星巴克咖啡-南山旗舰店")).toBe("星巴克咖啡");
    expect(normalizeMerchantCore("星巴克咖啡旗舰店")).toBe("星巴克咖啡");
    expect(normalizeMerchantCore("星巴克咖啡南山旗舰店")).toBe("星巴克咖啡南山");
    expect(normalizeMerchantCore("麦当劳 #1024")).toBe("麦当劳");
    expect(normalizeMerchantCore("瑞幸·科技园 No.12")).toBe("瑞幸科技园");
  });

  it("bigramDiceSimilarity 区分相似与无关字符串", () => {
    expect(bigramDiceSimilarity("瑞幸咖啡", "瑞幸咖啡")).toBe(1);
    expect(bigramDiceSimilarity("瑞幸咖啡厅", "瑞幸咖啡馆")).toBeGreaterThan(0.5);
    expect(bigramDiceSimilarity("全家便利店", "罗森便利店")).toBeGreaterThanOrEqual(0.5);
    expect(bigramDiceSimilarity("a", "a")).toBe(1);
    expect(bigramDiceSimilarity("a", "b")).toBe(0);
    expect(bigramDiceSimilarity("", "瑞幸")).toBe(0);
  });
});

describe("classifyByHistory 三级匹配与防误判", () => {
  it("Tier 1 精确匹配（含繁简转换）", () => {
    const stats = [
      stat({ merchant: "瑞幸咖啡", categoryId: "cat_drink", count: 3 }),
    ];
    const match = classifyByHistory({ merchant: "  瑞幸咖啡  ", txType: "expense" }, stats);
    expect(match).not.toBeNull();
    expect(match?.strategy).toBe("exact");
    expect(match?.categoryId).toBe("cat_drink");
    expect(match?.sampleCount).toBe(3);
    expect(match?.confidence).toBeCloseTo(0.96);
  });

  it("Tier 2 跨分店核心名匹配", () => {
    const stats = [
      stat({ merchant: "瑞幸咖啡（科技园店）", categoryId: "cat_drink", count: 2 }),
    ];
    const match = classifyByHistory({ merchant: "瑞幸咖啡（海岸城店）", txType: "expense" }, stats);
    expect(match).not.toBeNull();
    expect(match?.strategy).toBe("core");
    expect(match?.categoryId).toBe("cat_drink");
    expect(match?.confidence).toBeCloseTo(0.9);
  });

  it("Tier 3 相似度匹配（包含子串 / 共同前缀）", () => {
    const stats = [
      stat({ merchant: "星巴克臻选烘焙", categoryId: "cat_drink", count: 4 }),
    ];
    const match = classifyByHistory({ merchant: "星巴克臻选", txType: "expense" }, stats);
    expect(match).not.toBeNull();
    expect(match?.strategy).toBe("similar");
    expect(match?.categoryId).toBe("cat_drink");
  });

  it("拒绝泛型支付网关商户与 transfer 交易类型", () => {
    const stats = [
      stat({ merchant: "财付通-微信支付", categoryId: "cat_food", count: 10 }),
      stat({ merchant: "支付宝(中国)网络技术有限公司", categoryId: "cat_food", count: 10 }),
      stat({ merchant: "招商银行信用卡", categoryId: "cat_card", txType: "transfer", count: 5 }),
    ];
    expect(classifyByHistory({ merchant: "财付通-微信支付", txType: "expense" }, stats)).toBeNull();
    expect(classifyByHistory({ merchant: "支付宝", txType: "expense" }, stats)).toBeNull();
    expect(classifyByHistory({ merchant: "招商银行信用卡", txType: "transfer" }, stats)).toBeNull();
  });

  it("txType 隔离：expense 历史不匹配 income 查询", () => {
    const stats = [stat({ merchant: "公司食堂", categoryId: "cat_food", txType: "expense", count: 5 })];
    expect(classifyByHistory({ merchant: "公司食堂", txType: "income" }, stats)).toBeNull();
    expect(classifyByHistory({ merchant: "公司食堂", txType: "expense" }, stats)?.categoryId).toBe(
      "cat_food",
    );
  });

  it("防穿透：精确或核心历史 50/50 歧义时直接返回 null，不穿透到模糊层", () => {
    const stats = [
      stat({ merchant: "盒马鲜生", categoryId: "cat_food", count: 2 }),
      stat({ merchant: "盒马鲜生", categoryId: "cat_daily", count: 2 }),
      stat({ merchant: "盒马鲜生超市", categoryId: "cat_food", count: 10 }),
    ];
    expect(classifyByHistory({ merchant: "盒马鲜生", txType: "expense" }, stats)).toBeNull();
  });

  it("共享通用后缀但不同品牌（全家便利店 vs 罗森便利店）不误判", () => {
    const stats = [stat({ merchant: "全家便利店", categoryId: "cat_food", count: 5 })];
    expect(classifyByHistory({ merchant: "罗森便利店", txType: "expense" }, stats)).toBeNull();
  });

  it("allowedCategoryIds 白名单过滤已删除分类", () => {
    const stats = [stat({ merchant: "瑞幸咖啡", categoryId: "cat_deleted", count: 5 })];
    expect(
      classifyByHistory(
        { merchant: "瑞幸咖啡", txType: "expense", allowedCategoryIds: new Set(["cat_food"]) },
        stats,
      ),
    ).toBeNull();
  });
});

describe("summarizeLearnedMerchantPatterns", () => {
  it("聚合分店并过滤低一致性、泛型网关与已删除分类", () => {
    const stats: MerchantCategoryStat[] = [
      stat({ merchant: "瑞幸咖啡（科技园店）", categoryId: "cat_drink", count: 3 }),
      stat({ merchant: "瑞幸咖啡（海岸城店）", categoryId: "cat_drink", count: 2 }),
      stat({ merchant: "财付通-微信支付", categoryId: "cat_food", count: 9 }),
      stat({ merchant: "歧义商户", categoryId: "cat_a", count: 1 }),
      stat({ merchant: "歧义商户", categoryId: "cat_b", count: 1 }),
      stat({ merchant: "已删分类商户", categoryId: "cat_gone", count: 4 }),
    ];
    const patterns = summarizeLearnedMerchantPatterns(stats, {
      allowedCategoryIds: new Set(["cat_drink", "cat_food", "cat_a", "cat_b"]),
    });
    expect(patterns).toHaveLength(1);
    expect(patterns[0]).toMatchObject({
      normalizedCore: "瑞幸咖啡",
      categoryId: "cat_drink",
      matchCount: 5,
      totalCount: 5,
      consistency: 1,
    });
  });
});

describe("applyHistoryToUncategorized 回溯不变量", () => {
  it("仅更新未分类且未归档的流水，绝不触碰已分类与 archived", async () => {
    const updates: Transaction[] = [];
    const stats = [stat({ merchant: "瑞幸咖啡（科技园店）", categoryId: "cat_drink", count: 3 })];
    const seed = [
      makeTx({ id: "tx_u1", merchant: "瑞幸咖啡（海岸城店）", categoryId: null }),
      makeTx({ id: "tx_c1", merchant: "瑞幸咖啡", categoryId: "cat_other" }),
      makeTx({ id: "tx_a1", merchant: "瑞幸咖啡", categoryId: null, status: "archived" }),
      makeTx({ id: "tx_miss", merchant: "未知商户", categoryId: null }),
    ];
    const repo = {
      async listMerchantCategoryStats() {
        return stats;
      },
      async listCategories() {
        return [
          {
            id: "cat_drink",
            parentId: null,
            name: "饮品",
            txType: "expense",
            icon: "",
            color: "",
            sortOrder: 0,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ];
      },
      async listUncategorizedTransactions() {
        return seed.filter((tx) => tx.categoryId === null && tx.status !== "archived");
      },
      async updateTransaction(next: Transaction) {
        updates.push(next);
      },
    } as unknown as LedgerRepository;

    const res = await applyHistoryToUncategorized(repo, {
      now: () => "2026-12-20T00:00:00.000Z",
    });
    expect(res).toEqual({ scanned: 2, updated: 1, updatedIds: ["tx_u1"] });
    expect(updates[0]?.categoryId).toBe("cat_drink");
    expect(updates[0]?.updatedAt).toBe("2026-12-20T00:00:00.000Z");
  });
});
