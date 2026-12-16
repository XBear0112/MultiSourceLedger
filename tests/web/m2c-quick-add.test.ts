import { describe, expect, it } from "vitest";
import type { Category } from "@ledger/core";
import {
  applyKeypadKey,
  buildQuickAddPayload,
  groupCategoriesForMode,
  keypadStringToCents,
  toLocalDateTimeInputValue,
  type QuickAddMode,
} from "../../apps/web/src/lib/quick-add.ts";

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

function pressAll(current: string, keys: string): string {
  return keys
    .split("")
    .reduce((value, key) => applyKeypadKey(value, key as Parameters<typeof applyKeypadKey>[1]), current);
}

describe("applyKeypadKey", () => {
  it("前导零防呆：0 后按 0 保持 0，按 1-9 直接替换，按 . 变为 0.", () => {
    expect(applyKeypadKey("0", "0")).toBe("0");
    expect(applyKeypadKey("0", "7")).toBe("7");
    expect(applyKeypadKey("0", ".")).toBe("0.");
    expect(pressAll("0", "05")).toBe("5");
  });

  it("连续小数点防呆：已含小数点时再按 . 忽略", () => {
    expect(applyKeypadKey("12.5", ".")).toBe("12.5");
    expect(pressAll("0", "12.3.4")).toBe("12.34");
  });

  it("超过 2 位小数时忽略新增数字", () => {
    expect(applyKeypadKey("12.34", "5")).toBe("12.34");
    expect(pressAll("0", "0.299")).toBe("0.29");
  });

  it("超过 8 位整数时忽略新增数字", () => {
    expect(applyKeypadKey("12345678", "9")).toBe("12345678");
    expect(pressAll("0", "123456789")).toBe("12345678");
  });

  it("backspace 逐字删除，清空回到 0", () => {
    expect(applyKeypadKey("12.5", "backspace")).toBe("12.");
    expect(applyKeypadKey("5", "backspace")).toBe("0");
    expect(applyKeypadKey("0", "backspace")).toBe("0");
  });

  it("clear 一律重设为 0", () => {
    expect(applyKeypadKey("98765.43", "clear")).toBe("0");
    expect(applyKeypadKey("0", "clear")).toBe("0");
  });
});

describe("keypadStringToCents", () => {
  it("精确换算为整型分（含经典浮点陷阱 19.99）", () => {
    expect(keypadStringToCents("0.01")).toBe(1);
    expect(keypadStringToCents("19.99")).toBe(1999);
    expect(keypadStringToCents("0.29")).toBe(29);
    expect(keypadStringToCents("35.5")).toBe(3550);
    expect(keypadStringToCents("99999999.99")).toBe(9999999999);
  });

  it("非法或零值输入一律回 null", () => {
    expect(keypadStringToCents("0")).toBeNull();
    expect(keypadStringToCents("0.")).toBeNull();
    expect(keypadStringToCents("0.00")).toBeNull();
    expect(keypadStringToCents("")).toBeNull();
    expect(keypadStringToCents("-5")).toBeNull();
    expect(keypadStringToCents("12.345")).toBeNull();
    expect(keypadStringToCents("abc")).toBeNull();
    expect(keypadStringToCents("123456789")).toBeNull();
  });

  it("结果恒为正安全整数", () => {
    const cents = keypadStringToCents("99999999.99");
    expect(cents).not.toBeNull();
    expect(Number.isSafeInteger(cents)).toBe(true);
    expect(cents as number).toBeGreaterThan(0);
  });
});

describe("groupCategoriesForMode", () => {
  const categories: Category[] = [
    makeCategory({ id: "food", name: "餐饮", sortOrder: 2 }),
    makeCategory({ id: "food_coffee", name: "咖啡", parentId: "food", sortOrder: 2 }),
    makeCategory({ id: "food_meal", name: "正餐", parentId: "food", sortOrder: 1 }),
    makeCategory({ id: "transport", name: "交通", sortOrder: 1 }),
    makeCategory({ id: "salary", name: "工资", txType: "income", sortOrder: 1 }),
    // 孤儿分类：父级不存在于清单内，必须兜底为顶层
    makeCategory({ id: "orphan", name: "孤儿分类", parentId: "ghost_parent", sortOrder: 3 }),
  ];

  it("expense 模式过滤掉 income，父子分组并依 sortOrder 排序", () => {
    const groups = groupCategoriesForMode(categories, "expense");
    expect(groups.map((group) => group.parent.id)).toEqual(["transport", "food", "orphan"]);

    const food = groups.find((group) => group.parent.id === "food");
    expect(food?.children.map((child) => child.id)).toEqual(["food_meal", "food_coffee"]);
  });

  it("income 模式仅返回收入分类", () => {
    const groups = groupCategoriesForMode(categories, "income");
    expect(groups).toHaveLength(1);
    expect(groups[0]?.parent.id).toBe("salary");
    expect(groups[0]?.children).toEqual([]);
  });

  it("transfer 模式回空数组", () => {
    expect(groupCategoriesForMode(categories, "transfer")).toEqual([]);
  });

  it("孤儿分类（父级不在清单内）兜底为顶层分组", () => {
    const groups = groupCategoriesForMode(categories, "expense");
    const orphan = groups.find((group) => group.parent.id === "orphan");
    expect(orphan).toBeDefined();
    expect(orphan?.children).toEqual([]);
  });
});

describe("buildQuickAddPayload", () => {
  const base = {
    amountInput: "35.5",
    categoryId: "cat_1",
    accountId: "acc_1",
    merchant: "  星巴克  ",
    note: "  拿铁  ",
    localDateTime: "2026-12-16T08:30",
  };

  function build(mode: QuickAddMode, overrides: Partial<typeof base> = {}) {
    return buildQuickAddPayload({ mode, ...base, ...overrides });
  }

  it("expense 映射 out/expense，金额为精确两位小数字串并去除空白", () => {
    const result = build("expense");
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.payload.txType).toBe("expense");
    expect(result.payload.direction).toBe("out");
    expect(result.payload.amount).toBe("35.50");
    expect(result.payload.merchant).toBe("星巴克");
    expect(result.payload.note).toBe("拿铁");
    expect(result.payload.categoryId).toBe("cat_1");
    expect(result.payload.accountId).toBe("acc_1");
    expect(new Date(result.payload.occurredAt).getTime()).toBe(
      new Date("2026-12-16T08:30").getTime(),
    );
  });

  it("income 映射 in/income", () => {
    const result = build("income");
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.payload.txType).toBe("income");
    expect(result.payload.direction).toBe("in");
  });

  it("transfer 映射 out/transfer 并忽略 categoryId", () => {
    const result = build("transfer");
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.payload.txType).toBe("transfer");
    expect(result.payload.direction).toBe("out");
    expect(result.payload.categoryId).toBeUndefined();
  });

  it("非法金额回 ok:false", () => {
    for (const amountInput of ["0", "0.00", "abc", "12.345"]) {
      const result = build("expense", { amountInput });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.length).toBeGreaterThan(0);
      }
    }
  });

  it("非法时间回 ok:false", () => {
    const result = build("expense", { localDateTime: "not-a-date" });
    expect(result.ok).toBe(false);
  });

  it("空时间使用显式注入的 now，空白备注与商户被去除", () => {
    const now = new Date("2026-12-16T08:00:00.000Z");
    const result = buildQuickAddPayload(
      { mode: "expense", ...base, localDateTime: "  ", merchant: "   ", note: "   " },
      now,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.payload.occurredAt).toBe("2026-12-16T08:00:00.000Z");
    expect(result.payload.merchant).toBe("");
    expect(result.payload.note).toBeUndefined();
  });
});

describe("toLocalDateTimeInputValue", () => {
  it("产出 datetime-local 所需的本地时间串", () => {
    const value = toLocalDateTimeInputValue(new Date(2026, 11, 16, 8, 5));
    expect(value).toBe("2026-12-16T08:05");
    expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  });
});
