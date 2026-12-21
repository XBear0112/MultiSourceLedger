import { describe, expect, it } from "vitest";
import type { SuggestCategoryResponse } from "../../apps/web/src/lib/api.ts";
import {
  DEFAULT_TRANSACTIONS_FILTER,
  UNCATEGORIZED_TOKEN,
  buildRememberRuleInput,
  extractSuggestedCategoryId,
  toTransactionQueryFilter,
  toggleSelectAllPage,
  toggleSelection,
  type TransactionsFilterState,
} from "../../apps/web/src/lib/transactions-filter.ts";

const PAGING = { limit: 50, offset: 0 };

function makeState(overrides: Partial<TransactionsFilterState> = {}): TransactionsFilterState {
  return { ...DEFAULT_TRANSACTIONS_FILTER, ...overrides };
}

function suggest(overrides: Partial<SuggestCategoryResponse>): SuggestCategoryResponse {
  return {
    ok: true,
    source: "none",
    match: null,
    suggestion: null,
    llmConfigured: false,
    ...overrides,
  };
}

describe("toTransactionQueryFilter", () => {
  it("默认状态（all）只带分页，不带任何过滤条件", () => {
    const filter = toTransactionQueryFilter(makeState(), PAGING, new Date(2026, 11, 16, 10, 30));
    expect(filter).toEqual({ limit: 50, offset: 0 });
  });

  it("this_month 转为当月本地起止 ISO", () => {
    const now = new Date(2026, 11, 16, 10, 30);
    const filter = toTransactionQueryFilter(makeState({ datePreset: "this_month" }), PAGING, now);
    expect(filter.from).toBe(new Date(2026, 11, 1, 0, 0, 0, 0).toISOString());
    expect(filter.to).toBe(new Date(2026, 11, 31, 23, 59, 59, 999).toISOString());
  });

  it("last_30d 含今天共 30 天：now-29 天 00:00:00.000 ~ 今天 23:59:59.999", () => {
    const now = new Date(2026, 11, 16, 10, 30);
    const filter = toTransactionQueryFilter(makeState({ datePreset: "last_30d" }), PAGING, now);
    expect(filter.from).toBe(new Date(2026, 10, 17, 0, 0, 0, 0).toISOString());
    expect(filter.to).toBe(new Date(2026, 11, 16, 23, 59, 59, 999).toISOString());
  });

  it("custom 合法日期转当日起点与终点", () => {
    const filter = toTransactionQueryFilter(
      makeState({ datePreset: "custom", customFrom: "2026-03-01", customTo: "2026-03-31" }),
      PAGING,
    );
    expect(filter.from).toBe(new Date(2026, 2, 1, 0, 0, 0, 0).toISOString());
    expect(filter.to).toBe(new Date(2026, 2, 31, 23, 59, 59, 999).toISOString());
  });

  it("custom 非法或空日期安全忽略", () => {
    const empty = toTransactionQueryFilter(makeState({ datePreset: "custom" }), PAGING);
    expect(empty.from).toBeUndefined();
    expect(empty.to).toBeUndefined();

    const invalid = toTransactionQueryFilter(
      makeState({ datePreset: "custom", customFrom: "2026-02-31", customTo: "not-a-date" }),
      PAGING,
    );
    expect(invalid.from).toBeUndefined();
    expect(invalid.to).toBeUndefined();

    const partial = toTransactionQueryFilter(
      makeState({ datePreset: "custom", customFrom: "2026-03-01", customTo: "2026-13-01" }),
      PAGING,
    );
    expect(partial.from).toBe(new Date(2026, 2, 1, 0, 0, 0, 0).toISOString());
    expect(partial.to).toBeUndefined();
  });

  it("仅未分类映射为 uncategorizedOnly 且不带 categoryId", () => {
    const filter = toTransactionQueryFilter(
      makeState({ categoryFilter: UNCATEGORIZED_TOKEN }),
      PAGING,
    );
    expect(filter.uncategorizedOnly).toBe(true);
    expect(filter.categoryId).toBeUndefined();
  });

  it("具体分类直接作为 categoryId；空白字段一律省略；keyword 去空白", () => {
    const filter = toTransactionQueryFilter(
      makeState({
        categoryFilter: "cat-food",
        accountId: "acc-1",
        sourceType: "wechat_csv",
        txType: "expense",
        status: "pending_review",
        keyword: "  星巴克  ",
      }),
      PAGING,
    );
    expect(filter).toEqual({
      limit: 50,
      offset: 0,
      categoryId: "cat-food",
      accountId: "acc-1",
      sourceType: "wechat_csv",
      txType: "expense",
      status: "pending_review",
      keyword: "星巴克",
    });

    const blank = toTransactionQueryFilter(
      makeState({ keyword: "   ", accountId: "  ", categoryFilter: "  " }),
      PAGING,
    );
    expect(blank).toEqual({ limit: 50, offset: 0 });
  });
});

describe("extractSuggestedCategoryId", () => {
  it("本地规则命中：取 match 目标并标记规则名", () => {
    const result = extractSuggestedCategoryId(
      suggest({
        source: "rule",
        match: {
          ruleId: "rule-1",
          ruleName: "星巴克 → 咖啡",
          targetCategoryId: "cat-coffee",
          targetTxType: "expense",
        },
      }),
    );
    expect(result.categoryId).toBe("cat-coffee");
    expect(result.txType).toBe("expense");
    expect(result.sourceLabel).toBe("本地规则：星巴克 → 咖啡");
    expect(result.confidence).toBeNull();
  });

  it("历史学习命中：返回 categoryId、样本数文案与置信度", () => {
    const result = extractSuggestedCategoryId(
      suggest({
        source: "history",
        historyMatch: {
          categoryId: "cat-coffee",
          txType: "expense",
          confidence: 0.9,
          strategy: "core",
          matchedMerchant: "瑞幸咖啡（科技园店）",
          sampleCount: 4,
          consistency: 1,
        },
      }),
    );
    expect(result).toEqual({
      categoryId: "cat-coffee",
      txType: "expense",
      sourceLabel: "历史学习：瑞幸咖啡（科技园店）（4 笔）",
      confidence: 0.9,
    });
  });

  it("LLM 建议：安全读取 categoryId / txType / confidence", () => {
    const result = extractSuggestedCategoryId(
      suggest({
        source: "llm",
        suggestion: { categoryId: "cat-coffee", txType: "expense", confidence: 0.82 },
        llmConfigured: true,
      }),
    );
    expect(result).toEqual({
      categoryId: "cat-coffee",
      txType: "expense",
      sourceLabel: "LLM 建议",
      confidence: 0.82,
    });
  });

  it("LLM 建议字段缺失或类型不符时安全降级为 null", () => {
    const result = extractSuggestedCategoryId(
      suggest({ source: "llm", suggestion: { categoryId: 42, txType: "nope", confidence: "high" } }),
    );
    expect(result.categoryId).toBeNull();
    expect(result.txType).toBeNull();
    expect(result.confidence).toBeNull();
  });

  it("无建议（none / 规则无 match / suggestion 非对象）一律全 null", () => {
    expect(extractSuggestedCategoryId(suggest({ source: "none" }))).toEqual({
      categoryId: null,
      txType: null,
      sourceLabel: "",
      confidence: null,
    });
    expect(extractSuggestedCategoryId(suggest({ source: "rule", match: null })).categoryId).toBeNull();
    expect(extractSuggestedCategoryId(suggest({ source: "llm", suggestion: "text" })).categoryId).toBeNull();
  });
});

describe("buildRememberRuleInput", () => {
  it("正常组装：contains 模式、priority 100、回溯开关透传", () => {
    const result = buildRememberRuleInput({
      merchant: "  星巴克  ",
      categoryId: "cat-coffee",
      txType: "expense",
      applyRetroactively: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input).toEqual({
        name: "星巴克 → 自动分类",
        matchMode: "contains",
        merchantPattern: "星巴克",
        targetCategoryId: "cat-coffee",
        targetTxType: "expense",
        priority: 100,
        enabled: true,
        applyRetroactively: true,
      });
    }
  });

  it("超长商户名截断规则名到 64 字", () => {
    const merchant = "m".repeat(100);
    const result = buildRememberRuleInput({ merchant, categoryId: "cat-1", applyRetroactively: false });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.input.name.length).toBe(64);
      expect(result.input.merchantPattern).toBe(merchant);
      expect(result.input.targetTxType).toBeNull();
    }
  });

  it("空商户 / 空分类回 { ok: false }", () => {
    const noMerchant = buildRememberRuleInput({
      merchant: "   ",
      categoryId: "cat-1",
      applyRetroactively: false,
    });
    expect(noMerchant.ok).toBe(false);

    const noCategory = buildRememberRuleInput({
      merchant: "星巴克",
      categoryId: "  ",
      applyRetroactively: false,
    });
    expect(noCategory.ok).toBe(false);
    if (!noCategory.ok) {
      expect(noCategory.error.length).toBeGreaterThan(0);
    }
  });
});

describe("批次选取", () => {
  it("toggleSelection 勾选与取消，且不修改原集合", () => {
    const base: ReadonlySet<string> = new Set(["a"]);
    const added = toggleSelection(base, "b");
    expect([...added].sort()).toEqual(["a", "b"]);
    expect([...base]).toEqual(["a"]);
    const removed = toggleSelection(added, "a");
    expect([...removed]).toEqual(["b"]);
  });

  it("toggleSelectAllPage：部分选取 → 全选 → 再次点击全清，不影响其他页已选 ID", () => {
    const otherPage = "z-other-page";
    let selected: Set<string> = new Set([otherPage, "p1"]);

    selected = toggleSelectAllPage(selected, ["p1", "p2", "p3"]);
    expect([...selected].sort()).toEqual(["p1", "p2", "p3", otherPage].sort());

    selected = toggleSelectAllPage(selected, ["p1", "p2", "p3"]);
    expect([...selected]).toEqual([otherPage]);
  });

  it("空页 ID 不产生任何变化", () => {
    const selected: ReadonlySet<string> = new Set(["a"]);
    expect([...toggleSelectAllPage(selected, [])]).toEqual(["a"]);
  });
});
