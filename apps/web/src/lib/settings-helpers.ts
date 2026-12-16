import {
  validateRulePattern,
  type Account,
  type AccountKind,
  type Category,
  type RuleMatchMode,
  type TxType,
} from "@ledger/core";
import { ACCOUNT_KIND_LABELS, TX_TYPE_LABELS } from "./format";

/** 单一事实来源：标签一律复用 format.ts，全站统一 debit_card=储蓄卡、transfer=内部转账 */
export { ACCOUNT_KIND_LABELS, TX_TYPE_LABELS };

/**
 * M2-E 设置管理页的纯逻辑模块（零 DOM / 零 React 依赖，可直接在 Node Vitest 单测）。
 */

export type CategoryTxType = "expense" | "income";

export interface CategorySeed {
  name: string;
  txType: CategoryTxType;
  icon: string;
  color: string;
  sortOrder: number;
  /** null 表示一级分类；非 null 为所属一级分类的名称 */
  parentName: string | null;
}

export interface AccountSeed {
  name: string;
  kind: AccountKind;
}

export const MATCH_MODE_LABELS: Record<RuleMatchMode, string> = {
  contains: "包含",
  exact: "完全等于",
  regex: "正则",
};

/** 新增 / 编辑分类表单的常用 Emoji 快选 */
export const CATEGORY_ICON_PRESETS: ReadonlyArray<string> = [
  "🍜", "🍱", "☕", "🍎", "🚇", "🛍️", "🧴", "🏠",
  "🎮", "💊", "📦", "💼", "🎁", "💻", "📈", "💰",
];

/** 新增 / 编辑分类表单的常用色标快选 */
export const CATEGORY_COLOR_PRESETS: ReadonlyArray<string> = [
  "#ef4444", "#f97316", "#eab308", "#22c55e", "#10b981",
  "#06b6d4", "#3b82f6", "#6366f1", "#a855f7", "#ec4899",
  "#64748b", "#0f172a",
];

const EXPENSE_COLOR = "#ef4444";
const INCOME_COLOR = "#10b981";

/** 默认常用分类种子：一级 + 二级，sortOrder 递增 */
export const DEFAULT_CATEGORY_SEEDS: ReadonlyArray<CategorySeed> = [
  { name: "餐饮", txType: "expense", icon: "🍜", color: EXPENSE_COLOR, sortOrder: 10, parentName: null },
  { name: "正餐", txType: "expense", icon: "🍱", color: EXPENSE_COLOR, sortOrder: 11, parentName: "餐饮" },
  { name: "咖啡饮品", txType: "expense", icon: "☕", color: EXPENSE_COLOR, sortOrder: 12, parentName: "餐饮" },
  { name: "零食水果", txType: "expense", icon: "🍎", color: EXPENSE_COLOR, sortOrder: 13, parentName: "餐饮" },
  { name: "交通", txType: "expense", icon: "🚇", color: "#f97316", sortOrder: 20, parentName: null },
  { name: "购物", txType: "expense", icon: "🛍️", color: "#eab308", sortOrder: 30, parentName: null },
  { name: "日用百货", txType: "expense", icon: "🧴", color: "#22c55e", sortOrder: 40, parentName: null },
  { name: "居住水电", txType: "expense", icon: "🏠", color: "#06b6d4", sortOrder: 50, parentName: null },
  { name: "休闲娱乐", txType: "expense", icon: "🎮", color: "#6366f1", sortOrder: 60, parentName: null },
  { name: "医疗健康", txType: "expense", icon: "💊", color: "#a855f7", sortOrder: 70, parentName: null },
  { name: "其他支出", txType: "expense", icon: "📦", color: "#64748b", sortOrder: 80, parentName: null },
  { name: "工资薪金", txType: "income", icon: "💼", color: INCOME_COLOR, sortOrder: 10, parentName: null },
  { name: "奖金补贴", txType: "income", icon: "🎁", color: INCOME_COLOR, sortOrder: 20, parentName: null },
  { name: "副业兼职", txType: "income", icon: "💻", color: INCOME_COLOR, sortOrder: 30, parentName: null },
  { name: "理财收益", txType: "income", icon: "📈", color: INCOME_COLOR, sortOrder: 40, parentName: null },
  { name: "其他收入", txType: "income", icon: "💰", color: INCOME_COLOR, sortOrder: 50, parentName: null },
];

/** 默认常用账户种子 */
export const DEFAULT_ACCOUNT_SEEDS: ReadonlyArray<AccountSeed> = [
  { name: "微信零钱", kind: "wechat" },
  { name: "支付宝余额", kind: "alipay" },
  { name: "现金", kind: "cash" },
];

export interface SeedCategoryPlan {
  parentsToCreate: CategorySeed[];
  childrenToCreate: CategorySeed[];
}

function categoryKey(txType: string, parentName: string | null, name: string): string {
  return `${txType}|${parentName ?? ""}|${name}`;
}

/**
 * 纯函数：对比现有分类，过滤出仍需建立的默认分类。
 * 幂等键为 (txType, parentName, name)，重复点击「一键初始化」不会重复建置。
 */
export function planSeedCategories(existing: ReadonlyArray<Category>): SeedCategoryPlan {
  const byId = new Map<string, Category>();
  for (const category of existing) {
    byId.set(category.id, category);
  }

  const existingKeys = new Set<string>();
  for (const category of existing) {
    const parent = category.parentId === null ? null : byId.get(category.parentId) ?? null;
    existingKeys.add(categoryKey(category.txType, parent === null ? null : parent.name, category.name));
  }

  const parentsToCreate: CategorySeed[] = [];
  const childrenToCreate: CategorySeed[] = [];

  for (const seed of DEFAULT_CATEGORY_SEEDS) {
    if (existingKeys.has(categoryKey(seed.txType, seed.parentName, seed.name))) {
      continue;
    }
    if (seed.parentName === null) {
      parentsToCreate.push(seed);
    } else {
      childrenToCreate.push(seed);
    }
  }

  return { parentsToCreate, childrenToCreate };
}

/** 纯函数：对比现有账户（按 kind + name），返回仍需建立的默认账户。 */
export function planSeedAccounts(existing: ReadonlyArray<Account>): AccountSeed[] {
  const existingKeys = new Set<string>();
  for (const account of existing) {
    existingKeys.add(`${account.kind}|${account.name}`);
  }
  return DEFAULT_ACCOUNT_SEEDS.filter((seed) => !existingKeys.has(`${seed.kind}|${seed.name}`));
}

export interface CategoryTreeNode {
  parent: Category;
  children: Category[];
}

function sortCategories(list: Category[]): Category[] {
  return [...list].sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) {
      return a.sortOrder - b.sortOrder;
    }
    return a.name.localeCompare(b.name, "zh-Hans-CN");
  });
}

/**
 * 纯函数：把同一 txType 的分类整理为「一级 + 二级」树。
 * 父级不在清单中的孤儿分类兜底升为顶层，保证不会丢数据。
 */
export function buildCategoryTree(
  categories: ReadonlyArray<Category>,
  txType: CategoryTxType,
): CategoryTreeNode[] {
  const scoped = categories.filter((category) => category.txType === txType);
  const byId = new Map(scoped.map((category) => [category.id, category] as const));

  const roots: Category[] = [];
  const rootIds = new Set<string>();
  for (const category of scoped) {
    if (category.parentId === null || !byId.has(category.parentId)) {
      roots.push(category);
      rootIds.add(category.id);
    }
  }

  const childMap = new Map<string, Category[]>();
  for (const category of scoped) {
    if (rootIds.has(category.id)) {
      continue;
    }
    // 逐级向上找顶层祖先；意外存在的三级以上分类归并到顶层祖先下，绝不静默消失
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
      // 父级链成环或不可达：兜底升为顶层，保证不丢数据
      roots.push(category);
      continue;
    }
    const list = childMap.get(topId);
    if (list) {
      list.push(category);
    } else {
      childMap.set(topId, [category]);
    }
  }

  return sortCategories(roots).map((parent) => ({
    parent,
    children: sortCategories(childMap.get(parent.id) ?? []),
  }));
}

/**
 * 纯函数：返回某个分类可选的父级清单。
 * 过滤自身与自身所有后代，杜绝编辑时把分类挂到自己或自己的子孙下造成循环父级。
 */
export function getAvailableParentCategories(
  categories: ReadonlyArray<Category>,
  txType: CategoryTxType,
  editingCategoryId?: string | null,
): Category[] {
  const scoped = categories.filter((category) => category.txType === txType);
  // 严格维护「一 / 二级」层级不变量：只有一级分类（parentId === null）可作为父级
  const topLevel = scoped.filter((category) => category.parentId === null);
  if (!editingCategoryId) {
    return sortCategories(topLevel);
  }

  // 带子分类的一级分类若被降为二级，会间接制造三级分类：一律禁止（返回空清单）
  const hasChildren = scoped.some((category) => category.parentId === editingCategoryId);
  if (hasChildren) {
    return [];
  }

  return sortCategories(topLevel.filter((category) => category.id !== editingCategoryId));
}

// ---------------------------------------------------------------- 表单校验

export interface AccountFormInput {
  name: string;
  kind: AccountKind;
  institution: string;
  last4: string;
}

export interface ValidatedAccountForm {
  name: string;
  kind: AccountKind;
  institution: string;
  last4: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const LAST4_PATTERN = /^\d{4}$/;

/**
 * 纯函数：账户表单前端校验。
 * last4 严格限制为空字符串或 4 位数字，杜绝完整卡号进入前端与数据库。
 */
export function validateAccountForm(
  input: AccountFormInput,
): ValidationResult<ValidatedAccountForm> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 64) {
    return { ok: false, error: "账户名称需为 1～64 个字符" };
  }

  const institution = input.institution.trim();
  if (institution.length > 64) {
    return { ok: false, error: "开户机构最多 64 个字符" };
  }

  const last4 = input.last4.trim();
  if (last4 !== "" && !LAST4_PATTERN.test(last4)) {
    return { ok: false, error: "尾号仅能填写后 4 位数字（或留空），切勿输入完整卡号" };
  }

  return { ok: true, value: { name, kind: input.kind, institution, last4 } };
}

export interface RuleFormInput {
  name: string;
  matchMode: RuleMatchMode;
  merchantPattern: string;
  targetCategoryId: string;
  targetTxType: TxType | "";
  priority: string;
  enabled: boolean;
}

export interface ValidatedRuleForm {
  name: string;
  matchMode: RuleMatchMode;
  merchantPattern: string;
  targetCategoryId: string | null;
  targetTxType: TxType | null;
  priority: number;
  enabled: boolean;
}

const MATCH_MODES: ReadonlySet<string> = new Set<RuleMatchMode>(["contains", "exact", "regex"]);
const TX_TYPES: ReadonlySet<string> = new Set<TxType>(["expense", "income", "transfer", "refund"]);

/** 纯函数：规则表单前端校验。 */
export function validateRuleForm(input: RuleFormInput): ValidationResult<ValidatedRuleForm> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 64) {
    return { ok: false, error: "规则名称需为 1～64 个字符" };
  }

  if (!MATCH_MODES.has(input.matchMode)) {
    return { ok: false, error: "匹配模式不合法" };
  }

  const merchantPattern = input.merchantPattern.trim();
  // 单一事实来源：模式校验（含 ReDoS 嵌套量词拦截）一律复用 @ledger/core
  const patternCheck = validateRulePattern(merchantPattern, input.matchMode);
  if (!patternCheck.ok) {
    return { ok: false, error: `商户匹配模式不合法：${patternCheck.error}` };
  }

  const targetCategoryId = input.targetCategoryId.trim();
  const targetTxType = input.targetTxType;
  if (targetCategoryId === "" && targetTxType === "") {
    return { ok: false, error: "目标分类与目标交易类型不能同时为空" };
  }
  if (targetTxType !== "" && !TX_TYPES.has(targetTxType)) {
    return { ok: false, error: "目标交易类型不合法" };
  }

  const rawPriority = input.priority.trim();
  if (!/^\d+$/.test(rawPriority)) {
    return { ok: false, error: "优先级需为 1～10000 的整数" };
  }
  const priority = Number(rawPriority);
  if (!Number.isInteger(priority) || priority < 1 || priority > 10000) {
    return { ok: false, error: "优先级需为 1～10000 的整数" };
  }

  return {
    ok: true,
    value: {
      name,
      matchMode: input.matchMode,
      merchantPattern,
      targetCategoryId: targetCategoryId === "" ? null : targetCategoryId,
      targetTxType: targetTxType === "" ? null : (targetTxType as TxType),
      priority,
      enabled: input.enabled,
    },
  };
}
