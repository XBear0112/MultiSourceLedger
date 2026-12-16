import type { SourceType, TxStatus, TxType } from "@ledger/core";
import { getCurrentMonthRange } from "./format";
import type {
  CreateRuleInput,
  SuggestCategoryResponse,
  TransactionQueryFilter,
} from "./api";

/**
 * M2-D 待确认收件匣 / 流水明细：零 DOM 依赖的纯逻辑模块（可在 Node Vitest 直接单测）。
 * 金额一律以「整型分」表达；日期一律由纯字符串 + Date 构造，不做任何浮点金额运算。
 */

export type DatePreset = "all" | "this_month" | "last_30d" | "custom";

/** 「仅未分类」哨兵值：不能与真实 categoryId 冲突 */
export const UNCATEGORIZED_TOKEN = "__uncategorized__";

export interface TransactionsFilterState {
  datePreset: DatePreset;
  /** YYYY-MM-DD */
  customFrom: string;
  /** YYYY-MM-DD */
  customTo: string;
  /** "" 全部 | UNCATEGORIZED_TOKEN 仅未分类 | 具体 categoryId */
  categoryFilter: string;
  accountId: string;
  sourceType: SourceType | "";
  txType: TxType | "";
  status: TxStatus | "";
  keyword: string;
}

export const DEFAULT_TRANSACTIONS_FILTER: TransactionsFilterState = {
  datePreset: "all",
  customFrom: "",
  customTo: "",
  categoryFilter: "",
  accountId: "",
  sourceType: "",
  txType: "",
  status: "",
  keyword: "",
};

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
}

/** 严格解析 YYYY-MM-DD；非法形态与不存在的日期（2026-02-31）一律回 null */
function parseLocalDate(value: string): LocalDateParts | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = DATE_PATTERN.exec(value.trim());
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const probe = new Date(year, month - 1, day);
  if (
    probe.getFullYear() !== year ||
    probe.getMonth() !== month - 1 ||
    probe.getDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function startOfDayIso(parts: LocalDateParts): string {
  return new Date(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0).toISOString();
}

function endOfDayIso(parts: LocalDateParts): string {
  return new Date(parts.year, parts.month - 1, parts.day, 23, 59, 59, 999).toISOString();
}

/**
 * 把 UI 筛选状态转成 GET /api/transactions 的查询条件。
 * - 空字符串字段一律省略（后端视为「不过滤」）
 * - 仅未分类映射为 uncategorizedOnly: true，且绝不同时送 categoryId
 */
export function toTransactionQueryFilter(
  state: TransactionsFilterState,
  paging: { limit: number; offset: number },
  now: Date = new Date(),
): TransactionQueryFilter {
  const filter: TransactionQueryFilter = {
    limit: paging.limit,
    offset: paging.offset,
  };

  if (state.datePreset === "this_month") {
    const range = getCurrentMonthRange(now);
    filter.from = range.from;
    filter.to = range.to;
  } else if (state.datePreset === "last_30d") {
    const year = now.getFullYear();
    const month = now.getMonth();
    const day = now.getDate();
    // 含今天共 30 天：now - 29 天 00:00:00.000 ~ 今天 23:59:59.999
    filter.from = new Date(year, month, day - 29, 0, 0, 0, 0).toISOString();
    filter.to = new Date(year, month, day, 23, 59, 59, 999).toISOString();
  } else if (state.datePreset === "custom") {
    const from = parseLocalDate(state.customFrom);
    const to = parseLocalDate(state.customTo);
    if (from !== null) {
      filter.from = startOfDayIso(from);
    }
    if (to !== null) {
      filter.to = endOfDayIso(to);
    }
  }

  const category = state.categoryFilter.trim();
  if (category === UNCATEGORIZED_TOKEN) {
    filter.uncategorizedOnly = true;
  } else if (category !== "") {
    filter.categoryId = category;
  }

  const accountId = state.accountId.trim();
  if (accountId !== "") {
    filter.accountId = accountId;
  }
  if (state.sourceType !== "") {
    filter.sourceType = state.sourceType;
  }
  if (state.txType !== "") {
    filter.txType = state.txType;
  }
  if (state.status !== "") {
    filter.status = state.status;
  }

  const keyword = state.keyword.trim();
  if (keyword !== "") {
    filter.keyword = keyword;
  }

  return filter;
}

// ---------------------------------------------------------------- 智能推荐

export interface SuggestedCategoryResult {
  categoryId: string | null;
  txType: TxType | null;
  sourceLabel: string;
  confidence: number | null;
}

const TX_TYPE_VALUES: ReadonlySet<string> = new Set(["expense", "income", "transfer", "refund"]);

function readStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function readTxTypeOrNull(value: unknown): TxType | null {
  return typeof value === "string" && TX_TYPE_VALUES.has(value) ? (value as TxType) : null;
}

function readConfidenceOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 从 /api/classify/suggest 响应安全提取可填入下拉框的分类建议。
 * - rule 命中：取 match.targetCategoryId / targetTxType
 * - llm 建议：suggestion 为对象时安全读取（字段缺失/类型不符一律 null）
 * - 其他：一律 null，sourceLabel 为空串
 */
export function extractSuggestedCategoryId(res: SuggestCategoryResponse): SuggestedCategoryResult {
  if (res.source === "rule" && res.match != null) {
    return {
      categoryId: res.match.targetCategoryId ?? null,
      txType: res.match.targetTxType ?? null,
      sourceLabel: `本地规则：${res.match.ruleName}`,
      confidence: null,
    };
  }

  if (res.source === "llm" && typeof res.suggestion === "object" && res.suggestion !== null) {
    const suggestion = res.suggestion as Record<string, unknown>;
    return {
      categoryId: readStringOrNull(suggestion.categoryId),
      txType: readTxTypeOrNull(suggestion.txType),
      sourceLabel: "LLM 建议",
      confidence: readConfidenceOrNull(suggestion.confidence),
    };
  }

  return { categoryId: null, txType: null, sourceLabel: "", confidence: null };
}

// ---------------------------------------------------------------- 记住规则

/** 规则名上限：与后端校验对齐，超过即截断 */
const MAX_RULE_NAME_LENGTH = 64;

export type RememberRuleResult =
  | { ok: true; input: CreateRuleInput }
  | { ok: false; error: string };

/** 组装「改类并记住规则」的 POST /api/rules 载荷（零浮点、纯字符串处理） */
export function buildRememberRuleInput(params: {
  merchant: string;
  categoryId: string;
  txType?: TxType | null;
  applyRetroactively: boolean;
}): RememberRuleResult {
  const merchant = typeof params.merchant === "string" ? params.merchant.trim() : "";
  if (merchant === "") {
    return { ok: false, error: "请填写商户关键词后再创建规则" };
  }

  const categoryId = typeof params.categoryId === "string" ? params.categoryId.trim() : "";
  if (categoryId === "") {
    return { ok: false, error: "请先选择消费分类" };
  }

  const name = `${merchant} → 自动分类`.slice(0, MAX_RULE_NAME_LENGTH);

  return {
    ok: true,
    input: {
      name,
      matchMode: "contains",
      merchantPattern: merchant,
      targetCategoryId: categoryId,
      targetTxType: params.txType ?? null,
      priority: 100,
      enabled: true,
      applyRetroactively: params.applyRetroactively,
    },
  };
}

// ---------------------------------------------------------------- 批次选取

/** 单笔勾选 / 取消（纯函数，返回新 Set，不改原集合） */
export function toggleSelection(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return next;
}

/** 本页全选 / 取消本页全选；不影响其他页已选 ID */
export function toggleSelectAllPage(
  selected: ReadonlySet<string>,
  pageIds: ReadonlyArray<string>,
): Set<string> {
  const next = new Set(selected);
  const allSelected = pageIds.length > 0 && pageIds.every((id) => next.has(id));
  for (const id of pageIds) {
    if (allSelected) {
      next.delete(id);
    } else {
      next.add(id);
    }
  }
  return next;
}
