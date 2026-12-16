import type {
  ClassificationMatch,
  ClassificationRule,
  RuleMatchMode,
  Transaction,
} from "../domain/transaction.ts";
import type { LedgerRepository } from "../ports/repository.ts";
import { toSimplifiedForMatch } from "./ocr-parser.ts";

const MAX_PATTERN_LENGTH = 200;
const MAX_REGEX_LENGTH = 120;
/** 嵌套量词（(a+)+ 之类）是典型 ReDoS 形态，一律拒绝 */
const REDOS_PATTERN = /\([^)]*[+*][^)]*\)[+*?{]/;

export type RulePatternValidation = { ok: true } | { ok: false; error: string };

function normalizeForMatch(value: string): string {
  return toSimplifiedForMatch(value).trim().toLowerCase();
}

/** 校验规则模式：长度上限 + ReDoS 形态拦截 + 正则可编译性 */
export function validateRulePattern(
  pattern: string,
  matchMode: RuleMatchMode,
): RulePatternValidation {
  if (typeof pattern !== "string") {
    return { ok: false, error: "merchantPattern must be a string" };
  }
  const trimmed = pattern.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_PATTERN_LENGTH) {
    return {
      ok: false,
      error: `merchantPattern must be 1..${MAX_PATTERN_LENGTH} characters`,
    };
  }
  if (matchMode === "regex") {
    if (trimmed.length > MAX_REGEX_LENGTH) {
      return { ok: false, error: `regex merchantPattern must be at most ${MAX_REGEX_LENGTH} characters` };
    }
    if (REDOS_PATTERN.test(trimmed)) {
      return { ok: false, error: "regex merchantPattern contains nested quantifiers (ReDoS risk)" };
    }
    try {
      new RegExp(trimmed, "i");
    } catch {
      return { ok: false, error: "merchantPattern is not a valid regular expression" };
    }
  }
  return { ok: true };
}

function compareRules(a: ClassificationRule, b: ClassificationRule): number {
  if (a.priority !== b.priority) {
    return a.priority - b.priority;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? -1 : 1;
  }
  if (a.id === b.id) {
    return 0;
  }
  return a.id < b.id ? -1 : 1;
}

function ruleMatches(rule: ClassificationRule, merchant: string, merchantNorm: string): boolean {
  if (rule.matchMode === "exact") {
    return merchantNorm === normalizeForMatch(rule.merchantPattern);
  }
  if (rule.matchMode === "contains") {
    const patternNorm = normalizeForMatch(rule.merchantPattern);
    return patternNorm.length > 0 && merchantNorm.includes(patternNorm);
  }
  // regex：DB 里若意外存在坏正则，安全跳过该条，绝不抛未捕获异常
  try {
    const regex = new RegExp(rule.merchantPattern, "i");
    if (regex.test(merchant)) {
      return true;
    }
    const normalizedRaw = toSimplifiedForMatch(merchant);
    return normalizedRaw !== merchant && regex.test(normalizedRaw);
  } catch {
    return false;
  }
}

/**
 * 纯规则分类：priority ASC → createdAt ASC → id ASC，命中第一条即返回。
 * 仅评估 enabled === true 的规则；空商户直接返回 null。
 */
export function classifyMerchant(
  merchant: string,
  rules: ClassificationRule[],
): ClassificationMatch | null {
  if (typeof merchant !== "string" || merchant.trim() === "") {
    return null;
  }
  if (!Array.isArray(rules) || rules.length === 0) {
    return null;
  }
  const merchantNorm = normalizeForMatch(merchant);
  const enabled = rules.filter((rule) => rule && rule.enabled === true).sort(compareRules);
  for (const rule of enabled) {
    if (ruleMatches(rule, merchant, merchantNorm)) {
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        targetCategoryId: rule.targetCategoryId ?? null,
        targetTxType: rule.targetTxType ?? null,
      };
    }
  }
  return null;
}

export interface ApplyRulesResult {
  scanned: number;
  updated: number;
  updatedIds: string[];
}

export interface ApplyRulesOptions {
  ruleId?: string;
  now?: () => string;
}

const EMPTY_RESULT: ApplyRulesResult = { scanned: 0, updated: 0, updatedIds: [] };

/**
 * 回溯套用历史未分类流水。
 * 核心不变量：绝不修改已有 categoryId 的交易，也绝不触碰 archived 软删交易。
 */
export async function applyRulesToUncategorized(
  repo: LedgerRepository,
  options: ApplyRulesOptions = {},
): Promise<ApplyRulesResult> {
  if (!repo.listClassificationRules || !repo.listUncategorizedTransactions) {
    return { ...EMPTY_RESULT, updatedIds: [] };
  }
  const now = options.now ?? (() => new Date().toISOString());

  let rules: ClassificationRule[];
  if (options.ruleId) {
    const rule = repo.getClassificationRuleById
      ? await repo.getClassificationRuleById(options.ruleId)
      : null;
    if (!rule || rule.enabled !== true) {
      return { ...EMPTY_RESULT, updatedIds: [] };
    }
    rules = [rule];
  } else {
    rules = await repo.listClassificationRules({ enabledOnly: true });
  }
  if (!Array.isArray(rules) || rules.length === 0) {
    return { ...EMPTY_RESULT, updatedIds: [] };
  }

  const candidates = await repo.listUncategorizedTransactions();
  let scanned = 0;
  let updated = 0;
  const updatedIds: string[] = [];

  for (const tx of candidates) {
    // 双保险：SQL 已过滤，这里再守一次不变量
    if (!tx || tx.categoryId !== null || tx.status === "archived") {
      continue;
    }
    scanned += 1;
    const match = classifyMerchant(tx.merchant, rules);
    if (!match) {
      continue;
    }
    const nextCategoryId = match.targetCategoryId;
    const nextTxType =
      match.targetTxType !== null && match.targetTxType !== tx.txType ? match.targetTxType : null;
    if (nextCategoryId === null && nextTxType === null) {
      continue;
    }
    const next: Transaction = {
      ...tx,
      categoryId: nextCategoryId ?? tx.categoryId,
      txType: nextTxType ?? tx.txType,
      updatedAt: now(),
    };
    await repo.updateTransaction(next);
    updated += 1;
    updatedIds.push(tx.id);
  }

  return { scanned, updated, updatedIds };
}
