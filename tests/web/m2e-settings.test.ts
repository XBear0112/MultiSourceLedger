import { describe, expect, it } from "vitest";
import type { Account, Category } from "@ledger/core";
import {
  DEFAULT_ACCOUNT_SEEDS,
  DEFAULT_CATEGORY_SEEDS,
  buildCategoryTree,
  getAvailableParentCategories,
  planSeedAccounts,
  planSeedCategories,
  validateAccountForm,
  validateRuleForm,
} from "../../apps/web/src/lib/settings-helpers.ts";

function makeCategory(overrides: Partial<Category> & { id: string; name: string }): Category {
  return {
    parentId: null,
    txType: "expense",
    icon: "🍜",
    color: "#10b981",
    sortOrder: 0,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeAccount(overrides: Partial<Account> & { id: string; name: string }): Account {
  return {
    kind: "cash",
    institution: "",
    last4: "",
    isArchived: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

/** 模拟「一键初始化」真实写入后产生的分类集合（父级先建、子级后建） */
function materializeSeeds(): Category[] {
  const result: Category[] = [];
  let seq = 1;
  for (const seed of DEFAULT_CATEGORY_SEEDS) {
    if (seed.parentName !== null) {
      continue;
    }
    result.push(
      makeCategory({
        id: `c${seq++}`,
        name: seed.name,
        txType: seed.txType,
        icon: seed.icon,
        color: seed.color,
        sortOrder: seed.sortOrder,
      }),
    );
  }
  for (const seed of DEFAULT_CATEGORY_SEEDS) {
    if (seed.parentName === null) {
      continue;
    }
    const parent = result.find((c) => c.name === seed.parentName && c.txType === seed.txType);
    result.push(
      makeCategory({
        id: `c${seq++}`,
        name: seed.name,
        txType: seed.txType,
        icon: seed.icon,
        color: seed.color,
        sortOrder: seed.sortOrder,
        parentId: parent ? parent.id : null,
      }),
    );
  }
  return result;
}

describe("planSeedCategories", () => {
  it("空库时产出全部默认父子分类", () => {
    const plan = planSeedCategories([]);
    const parentSeeds = DEFAULT_CATEGORY_SEEDS.filter((s) => s.parentName === null);
    const childSeeds = DEFAULT_CATEGORY_SEEDS.filter((s) => s.parentName !== null);
    expect(plan.parentsToCreate).toHaveLength(parentSeeds.length);
    expect(plan.childrenToCreate).toHaveLength(childSeeds.length);
    expect(plan.parentsToCreate.map((s) => s.name)).toContain("餐饮");
    expect(plan.childrenToCreate.map((s) => s.name)).toContain("咖啡饮品");
  });

  it("对已建立集合再次执行时回传空数组（100% 幂等）", () => {
    const existing = materializeSeeds();
    const plan = planSeedCategories(existing);
    expect(plan.parentsToCreate).toEqual([]);
    expect(plan.childrenToCreate).toEqual([]);
  });

  it("部分存在时仅补建缺少项", () => {
    const existing = materializeSeeds().filter((c) => c.name !== "正餐");
    const plan = planSeedCategories(existing);
    expect(plan.parentsToCreate).toEqual([]);
    expect(plan.childrenToCreate.map((s) => s.name)).toEqual(["正餐"]);
  });

  it("父分类缺失时其子分类一并补建（父级不存在则子级无法归属）", () => {
    const existing = materializeSeeds().filter(
      (c) => c.name !== "餐饮" && c.parentId !== "餐饮",
    );
    const plan = planSeedCategories(existing);
    expect(plan.parentsToCreate.map((s) => s.name)).toEqual(["餐饮"]);
    expect(plan.childrenToCreate.map((s) => s.name)).toEqual(["正餐", "咖啡饮品", "零食水果"]);
  });
});

describe("planSeedAccounts", () => {
  it("空库时返回全部默认账户", () => {
    expect(planSeedAccounts([])).toHaveLength(DEFAULT_ACCOUNT_SEEDS.length);
  });

  it("部分存在时仅补建缺少项", () => {
    const existing = [makeAccount({ id: "a1", name: "微信零钱", kind: "wechat" })];
    const plan = planSeedAccounts(existing);
    expect(plan.map((s) => s.name)).toEqual(["支付宝余额", "现金"]);
  });

  it("重复执行幂等", () => {
    const existing = DEFAULT_ACCOUNT_SEEDS.map((seed, index) =>
      makeAccount({ id: `a${index}`, name: seed.name, kind: seed.kind }),
    );
    expect(planSeedAccounts(existing)).toEqual([]);
  });
});

describe("buildCategoryTree", () => {
  it("按 sortOrder 排序并挂载子分类", () => {
    const categories = [
      makeCategory({ id: "p2", name: "交通", sortOrder: 20 }),
      makeCategory({ id: "p1", name: "餐饮", sortOrder: 10 }),
      makeCategory({ id: "c2", name: "咖啡饮品", parentId: "p1", sortOrder: 12 }),
      makeCategory({ id: "c1", name: "正餐", parentId: "p1", sortOrder: 11 }),
    ];
    const tree = buildCategoryTree(categories, "expense");
    expect(tree.map((n) => n.parent.name)).toEqual(["餐饮", "交通"]);
    expect(tree[0].children.map((c) => c.name)).toEqual(["正餐", "咖啡饮品"]);
    expect(tree[1].children).toEqual([]);
  });

  it("父级不在清单中的孤儿兜底升为顶层", () => {
    const categories = [makeCategory({ id: "c1", name: "正餐", parentId: "missing" })];
    const tree = buildCategoryTree(categories, "expense");
    expect(tree).toHaveLength(1);
    expect(tree[0].parent.id).toBe("c1");
  });

  it("仅返回指定 txType 的分类", () => {
    const categories = [
      makeCategory({ id: "e1", name: "餐饮", txType: "expense" }),
      makeCategory({ id: "i1", name: "工资薪金", txType: "income" }),
    ];
    expect(buildCategoryTree(categories, "income").map((n) => n.parent.name)).toEqual(["工资薪金"]);
  });
});

describe("getAvailableParentCategories", () => {
  const categories = [
    makeCategory({ id: "A", name: "餐饮" }),
    makeCategory({ id: "B", name: "正餐", parentId: "A" }),
    makeCategory({ id: "C", name: "午餐", parentId: "B" }),
    makeCategory({ id: "D", name: "交通" }),
  ];

  it("仅回传一级分类：二级分类 B 不可被选为父级（杜绝三级分类）", () => {
    const available = getAvailableParentCategories(categories, "expense");
    expect(available.map((c) => c.id)).toEqual(["A", "D"]);
  });

  it("编辑已有子分类的一级分类 A 时回传 []，防止降级间接制造三级分类", () => {
    expect(getAvailableParentCategories(categories, "expense", "A")).toEqual([]);
  });

  it("编辑已有子分类的 B 时回传 []", () => {
    expect(getAvailableParentCategories(categories, "expense", "B")).toEqual([]);
  });

  it("编辑无子分类的一级分类 D 时排除自身", () => {
    expect(getAvailableParentCategories(categories, "expense", "D").map((c) => c.id)).toEqual(["A"]);
  });

  it("编辑二级叶子分类 C 时只允许挂到一级分类", () => {
    expect(getAvailableParentCategories(categories, "expense", "C").map((c) => c.id)).toEqual([
      "A",
      "D",
    ]);
  });
});

describe("buildCategoryTree 层级不变量", () => {
  it("意外存在的三级分类归并至顶层祖先的 children，不静默消失", () => {
    const categories = [
      makeCategory({ id: "p1", name: "餐饮", sortOrder: 10 }),
      makeCategory({ id: "c1", name: "正餐", parentId: "p1", sortOrder: 11 }),
      makeCategory({ id: "g1", name: "午餐", parentId: "c1", sortOrder: 12 }),
    ];
    const tree = buildCategoryTree(categories, "expense");
    expect(tree).toHaveLength(1);
    expect(tree[0].parent.id).toBe("p1");
    expect(tree[0].children.map((c) => c.id)).toEqual(["c1", "g1"]);
  });

  it("父级链成环时不丢数据（兜底升为顶层）", () => {
    const categories = [
      makeCategory({ id: "x", name: "甲", parentId: "y" }),
      makeCategory({ id: "y", name: "乙", parentId: "x" }),
    ];
    const tree = buildCategoryTree(categories, "expense");
    const all = tree.flatMap((n) => [n.parent.id, ...n.children.map((c) => c.id)]).sort();
    expect(all).toEqual(["x", "y"]);
  });
});

describe("validateRuleForm ReDoS 防护", () => {
  const base = {
    name: "规则",
    matchMode: "regex" as const,
    merchantPattern: "星巴克",
    targetCategoryId: "cat_1",
    targetTxType: "" as const,
    priority: "100",
    enabled: true,
  };

  it("拒绝嵌套量词正则 (a+)+$", () => {
    const res = validateRuleForm({ ...base, merchantPattern: "(a+)+$" });
    expect(res.ok).toBe(false);
  });

  it("合法正则仍可通过", () => {
    expect(validateRuleForm({ ...base, merchantPattern: "^星巴克.*" }).ok).toBe(true);
  });
});

describe("validateAccountForm", () => {
  it("合法 4 位尾号通过", () => {
    const res = validateAccountForm({
      name: "  招商银行信用卡 ",
      kind: "credit_card",
      institution: " 招商银行 ",
      last4: "8848",
    });
    expect(res).toEqual({
      ok: true,
      value: { name: "招商银行信用卡", kind: "credit_card", institution: "招商银行", last4: "8848" },
    });
  });

  it("空尾号通过", () => {
    const res = validateAccountForm({ name: "现金", kind: "cash", institution: "", last4: "" });
    expect(res.ok).toBe(true);
  });

  it("拒绝完整 16 位卡号", () => {
    const res = validateAccountForm({
      name: "招行",
      kind: "debit_card",
      institution: "",
      last4: "6225880000001234",
    });
    expect(res.ok).toBe(false);
  });

  it("拒绝非数字尾号", () => {
    const res = validateAccountForm({ name: "招行", kind: "debit_card", institution: "", last4: "12a4" });
    expect(res.ok).toBe(false);
  });

  it("拒绝空名称与超长名称", () => {
    expect(validateAccountForm({ name: "   ", kind: "cash", institution: "", last4: "" }).ok).toBe(false);
    expect(
      validateAccountForm({ name: "x".repeat(65), kind: "cash", institution: "", last4: "" }).ok,
    ).toBe(false);
  });
});

describe("validateRuleForm", () => {
  const base = {
    name: "星巴克 → 咖啡饮品",
    matchMode: "contains" as const,
    merchantPattern: "星巴克",
    targetCategoryId: "cat-1",
    targetTxType: "" as const,
    priority: "100",
    enabled: true,
  };

  it("正常通过并归一化", () => {
    const res = validateRuleForm(base);
    expect(res).toEqual({
      ok: true,
      value: {
        name: "星巴克 → 咖啡饮品",
        matchMode: "contains",
        merchantPattern: "星巴克",
        targetCategoryId: "cat-1",
        targetTxType: null,
        priority: 100,
        enabled: true,
      },
    });
  });

  it("双目标皆空拒绝", () => {
    const res = validateRuleForm({ ...base, targetCategoryId: "", targetTxType: "" });
    expect(res.ok).toBe(false);
  });

  it("仅目标交易类型时通过", () => {
    const res = validateRuleForm({ ...base, targetCategoryId: "", targetTxType: "expense" });
    expect(res.ok).toBe(true);
  });

  it("越界 priority 拒绝", () => {
    expect(validateRuleForm({ ...base, priority: "0" }).ok).toBe(false);
    expect(validateRuleForm({ ...base, priority: "10001" }).ok).toBe(false);
    expect(validateRuleForm({ ...base, priority: "1.5" }).ok).toBe(false);
    expect(validateRuleForm({ ...base, priority: "abc" }).ok).toBe(false);
  });

  it("过长 regex 拒绝", () => {
    const res = validateRuleForm({
      ...base,
      matchMode: "regex",
      merchantPattern: "a".repeat(121),
    });
    expect(res.ok).toBe(false);
  });

  it("非法正则语法拒绝", () => {
    const res = validateRuleForm({ ...base, matchMode: "regex", merchantPattern: "(unclosed" });
    expect(res.ok).toBe(false);
  });

  it("空商户模式拒绝", () => {
    expect(validateRuleForm({ ...base, merchantPattern: "  " }).ok).toBe(false);
  });
});
