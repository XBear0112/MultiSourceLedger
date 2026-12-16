import { describe, expect, it } from "vitest";
import {
  applyRulesToUncategorized,
  classifyMerchant,
  validateRulePattern,
} from "../../packages/core/src/index.ts";
import type {
  ClassificationRule,
  Transaction,
} from "../../packages/core/src/domain/transaction.ts";
import type { LedgerRepository } from "../../packages/core/src/ports/repository.ts";

function rule(overrides: Partial<ClassificationRule> = {}): ClassificationRule {
  return {
    id: "rule_1",
    name: "默认规则",
    priority: 100,
    merchantPattern: "瑞幸",
    matchMode: "contains",
    targetTxType: null,
    targetCategoryId: "cat_drink",
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("classifyMerchant 匹配模式", () => {
  it("exact / contains / regex 三种模式各自命中", () => {
    expect(
      classifyMerchant("瑞幸咖啡", [rule({ matchMode: "exact", merchantPattern: "瑞幸咖啡" })]),
    ).toMatchObject({ ruleId: "rule_1", targetCategoryId: "cat_drink" });

    expect(
      classifyMerchant("瑞幸咖啡（科技园店）", [
        rule({ matchMode: "exact", merchantPattern: "瑞幸咖啡" }),
      ]),
    ).toBeNull();

    expect(classifyMerchant("瑞幸咖啡（科技园店）", [rule({ matchMode: "contains" })])).toMatchObject(
      { targetCategoryId: "cat_drink" },
    );

    expect(
      classifyMerchant("LUCKIN COFFEE 瑞幸", [
        rule({ matchMode: "regex", merchantPattern: "^luckin\\s+coffee" }),
      ]),
    ).toMatchObject({ targetCategoryId: "cat_drink" });
  });

  it("空商户返回 null；停用规则一律略过", () => {
    expect(classifyMerchant("", [rule()])).toBeNull();
    expect(classifyMerchant("   ", [rule()])).toBeNull();
    expect(classifyMerchant("瑞幸咖啡", [rule({ enabled: false })])).toBeNull();
  });

  it("严格按 priority ASC → createdAt ASC → id ASC 排序，命中第一条即返回", () => {
    const rules = [
      rule({ id: "rule_b", priority: 50, targetCategoryId: "cat_b" }),
      rule({ id: "rule_a", priority: 10, targetCategoryId: "cat_a" }),
      rule({ id: "rule_c", priority: 10, createdAt: "2026-01-02T00:00:00.000Z", targetCategoryId: "cat_c" }),
    ];
    expect(classifyMerchant("瑞幸咖啡", rules)?.targetCategoryId).toBe("cat_a");

    const sameCreatedAt = [
      rule({ id: "rule_z", priority: 10, targetCategoryId: "cat_z" }),
      rule({ id: "rule_y", priority: 10, targetCategoryId: "cat_y" }),
    ];
    expect(classifyMerchant("瑞幸咖啡", sameCreatedAt)?.targetCategoryId).toBe("cat_y");
  });

  it("繁体商户与简体规则互通匹配", () => {
    const rules = [rule({ merchantPattern: "招商银行", matchMode: "contains" })];
    expect(classifyMerchant("招商銀行-信用卡还款", rules)?.ruleId).toBe("rule_1");
    expect(classifyMerchant("招商银行-信用卡还款", rules)?.ruleId).toBe("rule_1");
  });

  it("DB 中意外存在的坏正则被安全跳过，绝不抛异常", () => {
    const rules = [
      rule({ id: "bad", merchantPattern: "(", matchMode: "regex", priority: 1 }),
      rule({ id: "good", merchantPattern: "瑞幸", matchMode: "contains", priority: 2 }),
    ];
    expect(() => classifyMerchant("瑞幸咖啡", rules)).not.toThrow();
    expect(classifyMerchant("瑞幸咖啡", rules)?.ruleId).toBe("good");
  });
});

describe("validateRulePattern", () => {
  it("接受合法模式", () => {
    expect(validateRulePattern("瑞幸", "contains")).toEqual({ ok: true });
    expect(validateRulePattern("^luckin", "regex")).toEqual({ ok: true });
  });

  it("拒绝空串、超长、非法正则与嵌套量词 ReDoS", () => {
    expect(validateRulePattern("   ", "contains").ok).toBe(false);
    expect(validateRulePattern("x".repeat(201), "contains").ok).toBe(false);
    expect(validateRulePattern("(", "regex").ok).toBe(false);
    expect(validateRulePattern("x".repeat(121), "regex").ok).toBe(false);

    const redos = validateRulePattern("(a+)+$", "regex");
    expect(redos.ok).toBe(false);
    expect(redos.ok === false && redos.error).toContain("ReDoS");
  });
});

function tx(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: "tx_1",
    sourceHash: "hash_1",
    sourceType: "wechat_csv",
    sourceRef: null,
    occurredAt: "2026-12-10T09:00:00+08:00",
    amountCents: 1880,
    currency: "CNY",
    direction: "out",
    txType: "expense",
    status: "confirmed",
    accountId: null,
    categoryId: null,
    merchant: "瑞幸咖啡",
    note: "",
    rawPayload: null,
    importBatchId: null,
    createdAt: "2026-12-10T09:00:00.000Z",
    updatedAt: "2026-12-10T09:00:00.000Z",
    ...overrides,
  };
}

function fakeRepo(seed: Transaction[], rules: ClassificationRule[]): {
  repo: LedgerRepository;
  updates: Transaction[];
} {
  const updates: Transaction[] = [];
  const repo = {
    async findBySourceHash() {
      return null;
    },
    async insertTransaction() {},
    async listTransactions() {
      return seed;
    },
    async getTransactionById() {
      return null;
    },
    async findWindowCandidates() {
      return [];
    },
    async updateTransaction(next: Transaction) {
      updates.push(next);
    },
    async countTransactions() {
      return seed.length;
    },
    async insertImportBatch() {},
    async createSession() {},
    async findValidSessionByHash() {
      return null;
    },
    async deleteSessionByHash() {},
    async createWebhookToken() {},
    async listWebhookTokens() {
      return [];
    },
    async findActiveWebhookTokenByHash() {
      return null;
    },
    async touchWebhookTokenUsage() {},
    async revokeWebhookToken() {
      return false;
    },
    async revokeAllWebhookTokens() {
      return 0;
    },
    async listClassificationRules() {
      return rules;
    },
    async getClassificationRuleById(id: string) {
      return rules.find((item) => item.id === id) ?? null;
    },
    async listUncategorizedTransactions() {
      return seed.filter((item) => item.categoryId === null && item.status !== "archived");
    },
  } as unknown as LedgerRepository;
  return { repo, updates };
}

describe("applyRulesToUncategorized 回溯不变量", () => {
  it("只更新未分类流水，绝不触碰已分类与 archived 交易", async () => {
    const rules = [rule()];
    const seed = [
      tx({ id: "tx_uncat_1" }),
      tx({ id: "tx_uncat_2", merchant: "瑞幸咖啡（科技园店）" }),
      tx({ id: "tx_categorized", categoryId: "cat_other" }),
      tx({ id: "tx_archived", status: "archived" }),
      tx({ id: "tx_no_match", merchant: "全家便利店" }),
    ];
    const { repo, updates } = fakeRepo(seed, rules);

    const result = await applyRulesToUncategorized(repo, {
      now: () => "2026-12-15T00:00:00.000Z",
    });

    expect(result.scanned).toBe(3);
    expect(result.updated).toBe(2);
    expect(result.updatedIds.sort()).toEqual(["tx_uncat_1", "tx_uncat_2"]);
    expect(updates.every((item) => item.categoryId === "cat_drink")).toBe(true);
    expect(updates.every((item) => item.updatedAt === "2026-12-15T00:00:00.000Z")).toBe(true);
    expect(updates.map((item) => item.id)).not.toContain("tx_categorized");
    expect(updates.map((item) => item.id)).not.toContain("tx_archived");
  });

  it("指定 ruleId 但规则不存在或已停用时不做任何扫描", async () => {
    const { repo, updates } = fakeRepo([tx()], [rule({ enabled: false })]);
    expect(await applyRulesToUncategorized(repo, { ruleId: "rule_1" })).toEqual({
      scanned: 0,
      updated: 0,
      updatedIds: [],
    });
    expect(await applyRulesToUncategorized(repo, { ruleId: "missing" })).toEqual({
      scanned: 0,
      updated: 0,
      updatedIds: [],
    });
    expect(updates).toHaveLength(0);
  });
});
