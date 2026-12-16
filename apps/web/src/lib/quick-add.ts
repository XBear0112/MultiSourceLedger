import { formatCents, type Category, type TxDirection, type TxType } from "@ledger/core";
import type { CreateTransactionInput } from "./api";

/**
 * M2-C 极速手工记账：零 DOM 依赖的纯逻辑模块（可在 Node Vitest 直接测试）。
 * 金额一律以「整型分」表达，全程禁止浮点乘法（19.99 * 100 = 1998.9999999999998 这类陷阱）。
 */

export type KeypadKey =
  | "0"
  | "1"
  | "2"
  | "3"
  | "4"
  | "5"
  | "6"
  | "7"
  | "8"
  | "9"
  | "."
  | "backspace"
  | "clear";

export type QuickAddMode = "expense" | "income" | "transfer";

/** 整数位上限：最多 8 位（上限 99999999.99） */
const MAX_INTEGER_DIGITS = 8;
/** 小数位上限：最多 2 位（精确到分） */
const MAX_DECIMAL_DIGITS = 2;

const DIGITS: ReadonlySet<string> = new Set([
  "0",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
]);

/**
 * 大按钮数字键盘状态机。
 * - 初始显示为 "0"；前导零防呆（"0" 后按 1-9 替换，按 0 保持 "0"）
 * - 最多 8 位整数、2 位小数，超出即忽略新增数字
 * - 已含小数点时再按 "." 忽略；backspace 清空回到 "0"；clear 重设为 "0"
 */
export function applyKeypadKey(current: string, key: KeypadKey): string {
  const base = current === "" ? "0" : current;

  if (key === "clear") {
    return "0";
  }

  if (key === "backspace") {
    const next = base.slice(0, -1);
    return next === "" ? "0" : next;
  }

  if (key === ".") {
    return base.includes(".") ? base : `${base}.`;
  }

  if (!DIGITS.has(key)) {
    return base;
  }

  const dotIndex = base.indexOf(".");
  if (dotIndex >= 0) {
    const decimals = base.slice(dotIndex + 1);
    return decimals.length >= MAX_DECIMAL_DIGITS ? base : base + key;
  }

  if (base === "0") {
    return key === "0" ? "0" : key;
  }

  return base.length >= MAX_INTEGER_DIGITS ? base : base + key;
}

/**
 * 纯整数分换算：字符串拆分整数/小数部分后以「整数分」拼接，零浮点乘法。
 * 非法输入（0、空串、负数、非数字、超出 8 位整数 / 2 位小数）一律回 null。
 */
export function keypadStringToCents(input: string): number | null {
  if (typeof input !== "string") {
    return null;
  }
  const trimmed = input.trim();
  if (trimmed === "") {
    return null;
  }
  // 严格形态：0 或 1-8 位非前导零整数，可选 "." 加 0-2 位小数
  const pattern = /^(0|[1-9]\d{0,7})(\.\d{0,2})?$/;
  if (!pattern.test(trimmed)) {
    return null;
  }

  const parts = trimmed.split(".");
  const yuanPart = parts[0] ?? "";
  const decimalPart = parts[1] ?? "";
  if (yuanPart === "" || yuanPart.length > MAX_INTEGER_DIGITS || decimalPart.length > MAX_DECIMAL_DIGITS) {
    return null;
  }

  const paddedCents = decimalPart.padEnd(MAX_DECIMAL_DIGITS, "0");
  // 字符串拼接后再转整数：全程不出现 * 100 这类浮点运算
  const cents = Number(`${yuanPart}${paddedCents}`);

  if (!Number.isSafeInteger(cents) || cents <= 0) {
    return null;
  }
  return cents;
}

/**
 * 分类分组：按模式过滤后，把 parentId === null（或父级不在清单内的孤儿分类）
 * 作为顶层分组，子分类依 sortOrder 挂到对应父级的 children。
 */
export function groupCategoriesForMode(
  categories: ReadonlyArray<Category>,
  mode: QuickAddMode,
): Array<{ parent: Category; children: Category[] }> {
  if (mode === "transfer") {
    return [];
  }

  const pool = categories.filter((category) => category.txType === mode);
  const byId = new Map(pool.map((category) => [category.id, category] as const));
  const bySortOrder = (a: Category, b: Category): number =>
    a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

  const parents: Category[] = [];
  const rootIds = new Set<string>();
  for (const category of pool) {
    if (category.parentId === null || !byId.has(category.parentId)) {
      parents.push(category);
      rootIds.add(category.id);
    }
  }

  const childMap = new Map<string, Category[]>();
  for (const category of pool) {
    if (rootIds.has(category.id)) {
      continue;
    }
    // 意外存在的三级以上分类归并到顶层祖先，绝不静默消失（visited 防环）
    const visited = new Set<string>([category.id]);
    let cursor: Category = category;
    let topId: string | null = null;
    while (cursor.parentId !== null && byId.has(cursor.parentId)) {
      if (visited.has(cursor.parentId)) {
        break;
      }
      visited.add(cursor.parentId);
      cursor = byId.get(cursor.parentId) as Category;
      if (rootIds.has(cursor.id)) {
        topId = cursor.id;
        break;
      }
    }
    if (topId === null) {
      parents.push(category);
      continue;
    }
    const list = childMap.get(topId);
    if (list) {
      list.push(category);
    } else {
      childMap.set(topId, [category]);
    }
  }

  return parents.sort(bySortOrder).map((parent) => ({
    parent,
    children: (childMap.get(parent.id) ?? []).sort(bySortOrder),
  }));
}

/** 产出 `<input type="datetime-local">` 所需的本地时间串：YYYY-MM-DDTHH:mm */
export function toLocalDateTimeInputValue(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

const MODE_MAPPING: Record<QuickAddMode, { txType: TxType; direction: TxDirection }> = {
  expense: { txType: "expense", direction: "out" },
  income: { txType: "income", direction: "in" },
  transfer: { txType: "transfer", direction: "out" },
};

export interface QuickAddFormInput {
  mode: QuickAddMode;
  amountInput: string;
  categoryId: string | null;
  accountId: string | null;
  merchant: string;
  note: string;
  localDateTime: string;
}

export type QuickAddPayloadResult =
  | { ok: true; payload: CreateTransactionInput }
  | { ok: false; error: string };

/** 把抽屉表单状态转成 POST /api/transactions 的干净载荷（金额以 formatCents 精确两位小数字串表达） */
export function buildQuickAddPayload(
  input: QuickAddFormInput,
  now: Date = new Date(),
): QuickAddPayloadResult {
  const amountCents = keypadStringToCents(input.amountInput);
  if (amountCents === null) {
    return { ok: false, error: "请输入有效金额：大于 0，最多 8 位整数与 2 位小数" };
  }

  const local = input.localDateTime.trim();
  let occurredAt: string;
  if (local === "") {
    occurredAt = now.toISOString();
  } else {
    const parsed = new Date(local);
    if (Number.isNaN(parsed.getTime())) {
      return { ok: false, error: "时间格式无效，请重新选择交易时间" };
    }
    occurredAt = parsed.toISOString();
  }

  const mapping = MODE_MAPPING[input.mode];
  const payload: CreateTransactionInput = {
    occurredAt,
    merchant: input.merchant.trim(),
    amount: formatCents(amountCents),
    direction: mapping.direction,
    txType: mapping.txType,
    currency: "CNY",
  };

  // transfer 模式忽略 categoryId（内部转账不参与消费分类）
  if (input.mode !== "transfer" && input.categoryId !== null && input.categoryId.trim() !== "") {
    payload.categoryId = input.categoryId.trim();
  }

  if (input.accountId !== null && input.accountId.trim() !== "") {
    payload.accountId = input.accountId.trim();
  }

  const note = input.note.trim();
  if (note !== "") {
    payload.note = note;
  }

  return { ok: true, payload };
}
