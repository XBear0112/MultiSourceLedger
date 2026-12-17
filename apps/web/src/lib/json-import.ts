/**
 * 浏览器端 JSON 导入 —— 零 DOM 纯逻辑层（可在 Node Vitest 直接单测）。
 *
 * 支持两类输入：
 *  1. 本系统导出的 ExportJsonBundle v1（version === "1" 且含 transactions）—— 备份一键还原；
 *  2. 通用 JSON 交易数组（IngestDraft[] / { drafts } / { transactions }）。
 *
 * 金额一律整型分；字符串金额只允许经 @ledger/core 的 parseAmountToCents 转换（禁止浮点乘法）。
 */
import {
  parseAmountToCents,
  type Account,
  type AccountKind,
  type Category,
  type ClassificationRule,
  type IngestDraft,
  type ParseWarning,
  type RuleMatchMode,
  type SourceType,
  type TxType,
} from "@ledger/core";

export interface BackupCategoryInput {
  id: string;
  parentId: string | null;
  name: string;
  txType: "expense" | "income";
  icon: string;
  color: string;
  sortOrder: number;
}

export interface BackupAccountInput {
  id: string;
  name: string;
  kind: AccountKind;
  institution: string;
  last4: string;
  isArchived: boolean;
}

export interface BackupRuleInput {
  id: string;
  name: string;
  priority: number;
  merchantPattern: string;
  matchMode: RuleMatchMode;
  targetTxType: TxType | null;
  targetCategoryId: string | null;
  enabled: boolean;
}

export interface JsonBackupMetadata {
  categories: BackupCategoryInput[];
  accounts: BackupAccountInput[];
  classificationRules: BackupRuleInput[];
}

export type JsonImportKind = "backup_v1" | "drafts_array";

export interface ParsedJsonResult {
  kind: JsonImportKind;
  drafts: IngestDraft[];
  warnings: ParseWarning[];
  backupMetadata: JsonBackupMetadata | null;
  error: string | null;
}

const SOURCE_TYPES: ReadonlyArray<SourceType> = [
  "manual_web",
  "ios_shortcut_manual",
  "ios_shortcut_ocr",
  "ios_shortcut_sms",
  "wechat_csv",
  "alipay_csv",
  "bank_csv",
  "bank_email",
  "webhook_custom",
];

const TX_TYPES: ReadonlyArray<TxType> = ["expense", "income", "transfer", "refund"];

const ACCOUNT_KINDS: ReadonlyArray<AccountKind> = [
  "cash",
  "wechat",
  "alipay",
  "debit_card",
  "credit_card",
  "other",
];

const MATCH_MODES: ReadonlyArray<RuleMatchMode> = ["contains", "regex", "exact"];

const ISO_8601 =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSourceType(value: unknown): value is SourceType {
  return typeof value === "string" && (SOURCE_TYPES as ReadonlyArray<string>).includes(value);
}

function isTxType(value: unknown): value is TxType {
  return typeof value === "string" && (TX_TYPES as ReadonlyArray<string>).includes(value);
}

function isValidIso(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ISO_8601.test(value.trim()) &&
    !Number.isNaN(Date.parse(value))
  );
}

function isPositiveCents(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function optString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function defaultDirectionFor(txType: TxType): "out" | "in" {
  return txType === "income" || txType === "refund" ? "in" : "out";
}

// ------------------------------------------------------------------ 元数据解析

function parseBackupCategories(raw: unknown, warnings: ParseWarning[]): BackupCategoryInput[] {
  const out: BackupCategoryInput[] = [];
  if (raw === undefined || raw === null) {
    return out;
  }
  if (!Array.isArray(raw)) {
    warnings.push({ reason: "invalid_backup_categories" });
    return out;
  }
  raw.forEach((item, index) => {
    const line = index + 1;
    if (!isPlainObject(item)) {
      warnings.push({ line, reason: "invalid_backup_category" });
      return;
    }
    const { id, name, txType } = item;
    const parentId = item.parentId ?? null;
    if (typeof id !== "string" || id.trim() === "" || typeof name !== "string" || name.trim() === "") {
      warnings.push({ line, reason: "invalid_backup_category" });
      return;
    }
    if (txType !== "expense" && txType !== "income") {
      warnings.push({ line, reason: "invalid_backup_category_tx_type" });
      return;
    }
    if (parentId !== null && (typeof parentId !== "string" || parentId.trim() === "")) {
      warnings.push({ line, reason: "invalid_backup_category_parent" });
      return;
    }
    out.push({
      id,
      parentId,
      name,
      txType,
      icon: typeof item.icon === "string" ? item.icon : "",
      color: typeof item.color === "string" ? item.color : "",
      sortOrder:
        typeof item.sortOrder === "number" && Number.isFinite(item.sortOrder) ? item.sortOrder : 0,
    });
  });
  return out;
}

function parseBackupAccounts(raw: unknown, warnings: ParseWarning[]): BackupAccountInput[] {
  const out: BackupAccountInput[] = [];
  if (raw === undefined || raw === null) {
    return out;
  }
  if (!Array.isArray(raw)) {
    warnings.push({ reason: "invalid_backup_accounts" });
    return out;
  }
  raw.forEach((item, index) => {
    const line = index + 1;
    if (!isPlainObject(item)) {
      warnings.push({ line, reason: "invalid_backup_account" });
      return;
    }
    const { id, name, kind, last4 } = item;
    if (typeof id !== "string" || id.trim() === "" || typeof name !== "string" || name.trim() === "") {
      warnings.push({ line, reason: "invalid_backup_account" });
      return;
    }
    if (typeof kind !== "string" || !(ACCOUNT_KINDS as ReadonlyArray<string>).includes(kind)) {
      warnings.push({ line, reason: "invalid_backup_account_kind" });
      return;
    }
    const normalizedLast4 = typeof last4 === "string" ? last4 : "";
    if (normalizedLast4 !== "" && !/^\d{4}$/.test(normalizedLast4)) {
      warnings.push({ line, reason: "invalid_backup_account_last4" });
      return;
    }
    out.push({
      id,
      name,
      kind: kind as AccountKind,
      institution: typeof item.institution === "string" ? item.institution : "",
      last4: normalizedLast4,
      isArchived: item.isArchived === true,
    });
  });
  return out;
}

function parseBackupRules(raw: unknown, warnings: ParseWarning[]): BackupRuleInput[] {
  const out: BackupRuleInput[] = [];
  if (raw === undefined || raw === null) {
    return out;
  }
  if (!Array.isArray(raw)) {
    warnings.push({ reason: "invalid_backup_rules" });
    return out;
  }
  raw.forEach((item, index) => {
    const line = index + 1;
    if (!isPlainObject(item)) {
      warnings.push({ line, reason: "invalid_backup_rule" });
      return;
    }
    const { id, name, merchantPattern, matchMode, priority, enabled } = item;
    if (
      typeof id !== "string" ||
      id.trim() === "" ||
      typeof name !== "string" ||
      typeof merchantPattern !== "string" ||
      merchantPattern.trim() === "" ||
      typeof matchMode !== "string" ||
      !(MATCH_MODES as ReadonlyArray<string>).includes(matchMode) ||
      typeof priority !== "number" ||
      !Number.isFinite(priority) ||
      typeof enabled !== "boolean"
    ) {
      warnings.push({ line, reason: "invalid_backup_rule" });
      return;
    }
    const targetTxType = item.targetTxType ?? null;
    if (targetTxType !== null && !isTxType(targetTxType)) {
      warnings.push({ line, reason: "invalid_backup_rule_target" });
      return;
    }
    const targetCategoryId = item.targetCategoryId ?? null;
    if (targetCategoryId !== null && (typeof targetCategoryId !== "string" || targetCategoryId.trim() === "")) {
      warnings.push({ line, reason: "invalid_backup_rule_target" });
      return;
    }
    out.push({
      id,
      name,
      priority,
      merchantPattern,
      matchMode: matchMode as RuleMatchMode,
      targetTxType,
      targetCategoryId,
      enabled,
    });
  });
  return out;
}

// ------------------------------------------------------------------ 流水解析

function parseBackupTransaction(item: unknown, line: number, warnings: ParseWarning[]): IngestDraft | null {
  if (!isPlainObject(item)) {
    warnings.push({ line, reason: "invalid_transaction_record" });
    return null;
  }
  // 已归档流水是被合并的原件，重导会让金额膨胀 —— 一律跳过并显式告警
  if (item.status === "archived") {
    warnings.push({ line, reason: "skipped_archived_transaction" });
    return null;
  }
  if (!isSourceType(item.sourceType)) {
    warnings.push({ line, reason: "invalid_source_type" });
    return null;
  }
  if (!isValidIso(item.occurredAt)) {
    warnings.push({ line, reason: "invalid_occurred_at" });
    return null;
  }
  if (!isPositiveCents(item.amountCents)) {
    warnings.push({ line, reason: "invalid_amount_cents" });
    return null;
  }
  const direction = item.direction;
  if (direction !== "out" && direction !== "in") {
    warnings.push({ line, reason: "invalid_direction" });
    return null;
  }
  if (!isTxType(item.txType)) {
    warnings.push({ line, reason: "invalid_tx_type" });
    return null;
  }
  if (typeof item.merchant !== "string") {
    warnings.push({ line, reason: "invalid_merchant" });
    return null;
  }

  const draft: IngestDraft = {
    sourceType: item.sourceType,
    occurredAt: item.occurredAt,
    amountCents: item.amountCents,
    currency:
      typeof item.currency === "string" && item.currency.trim() !== "" ? item.currency : "CNY",
    direction,
    txType: item.txType,
    merchant: item.merchant,
  };
  const sourceRef = optString(item.sourceRef);
  if (sourceRef !== undefined) draft.sourceRef = sourceRef;
  const accountHint = optString(item.accountHint);
  if (accountHint !== undefined) draft.accountHint = accountHint;
  const categoryHint = optString(item.categoryHint);
  if (categoryHint !== undefined) draft.categoryHint = categoryHint;
  const accountId = optString(item.accountId);
  if (accountId !== undefined) draft.accountId = accountId;
  const categoryId = optString(item.categoryId);
  if (categoryId !== undefined) draft.categoryId = categoryId;
  const note = optString(item.note);
  if (note !== undefined) draft.note = note;
  const rawPayload = optString(item.rawPayload);
  if (rawPayload !== undefined) draft.rawPayload = rawPayload;
  return draft;
}

function parseGenericDraft(item: unknown, line: number, warnings: ParseWarning[]): IngestDraft | null {
  if (!isPlainObject(item)) {
    warnings.push({ line, reason: "invalid_transaction_record" });
    return null;
  }

  const sourceType = item.sourceType === undefined || item.sourceType === null ? "manual_web" : item.sourceType;
  if (!isSourceType(sourceType)) {
    warnings.push({ line, reason: "invalid_source_type" });
    return null;
  }
  if (!isValidIso(item.occurredAt)) {
    warnings.push({ line, reason: "invalid_occurred_at" });
    return null;
  }

  let amountCents: number | null = null;
  if (item.amountCents !== undefined && item.amountCents !== null) {
    if (!isPositiveCents(item.amountCents)) {
      warnings.push({ line, reason: "invalid_amount_cents" });
      return null;
    }
    amountCents = item.amountCents;
  } else if (typeof item.amount === "string" || typeof item.amount === "number") {
    try {
      amountCents = parseAmountToCents(item.amount);
    } catch {
      warnings.push({ line, reason: "invalid_amount" });
      return null;
    }
  } else {
    warnings.push({ line, reason: "missing_amount" });
    return null;
  }

  const txType = item.txType === undefined || item.txType === null ? "expense" : item.txType;
  if (!isTxType(txType)) {
    warnings.push({ line, reason: "invalid_tx_type" });
    return null;
  }
  const direction =
    item.direction === undefined || item.direction === null ? defaultDirectionFor(txType) : item.direction;
  if (direction !== "out" && direction !== "in") {
    warnings.push({ line, reason: "invalid_direction" });
    return null;
  }
  let merchant = "";
  if (item.merchant !== undefined && item.merchant !== null) {
    if (typeof item.merchant !== "string") {
      warnings.push({ line, reason: "invalid_merchant" });
      return null;
    }
    merchant = item.merchant;
  }

  const draft: IngestDraft = {
    sourceType,
    occurredAt: item.occurredAt,
    amountCents,
    currency:
      typeof item.currency === "string" && item.currency.trim() !== "" ? item.currency : "CNY",
    direction,
    txType,
    merchant,
  };
  const sourceRef = optString(item.sourceRef);
  if (sourceRef !== undefined) draft.sourceRef = sourceRef;
  const accountHint = optString(item.accountHint);
  if (accountHint !== undefined) draft.accountHint = accountHint;
  const categoryHint = optString(item.categoryHint);
  if (categoryHint !== undefined) draft.categoryHint = categoryHint;
  const accountId = optString(item.accountId);
  if (accountId !== undefined) draft.accountId = accountId;
  const categoryId = optString(item.categoryId);
  if (categoryId !== undefined) draft.categoryId = categoryId;
  const note = optString(item.note);
  if (note !== undefined) draft.note = note;
  const rawPayload = optString(item.rawPayload);
  if (rawPayload !== undefined) draft.rawPayload = rawPayload;
  return draft;
}

/**
 * 解析 JSON 文本：自动识别 ExportJsonBundle v1 与通用交易数组。
 * 任何语法错误 / 结构不符都回传中文 error 与空 drafts，绝不静默回空。
 */
export function parseJsonStatement(text: string, filename: string): ParsedJsonResult {
  const warnings: ParseWarning[] = [];
  let root: unknown;
  try {
    root = JSON.parse(stripBom(text));
  } catch (error) {
    return {
      kind: "drafts_array",
      drafts: [],
      warnings,
      backupMetadata: null,
      error:
        "文件「" +
        filename +
        "」不是合法的 JSON：" +
        (error instanceof Error ? error.message : "语法错误"),
    };
  }

  const isArrayRoot = Array.isArray(root);
  if (!isArrayRoot && !isPlainObject(root)) {
    return {
      kind: "drafts_array",
      drafts: [],
      warnings,
      backupMetadata: null,
      error: "文件「" + filename + "」的顶层既不是数组也不是对象，无法识别为交易数据",
    };
  }

  // ---- 格式 A：本系统备份包
  if (isPlainObject(root) && root.version === "1" && Array.isArray(root.transactions)) {
    const metadata: JsonBackupMetadata = {
      categories: parseBackupCategories(root.categories, warnings),
      accounts: parseBackupAccounts(root.accounts, warnings),
      classificationRules: parseBackupRules(root.classificationRules, warnings),
    };
    const drafts: IngestDraft[] = [];
    root.transactions.forEach((item, index) => {
      const draft = parseBackupTransaction(item, index + 1, warnings);
      if (draft !== null) {
        drafts.push(draft);
      }
    });

    const metadataTotal =
      metadata.categories.length + metadata.accounts.length + metadata.classificationRules.length;
    let error: string | null = null;
    if (drafts.length === 0 && metadataTotal === 0) {
      // 零静默回空：空备份必须显式报错
      warnings.push({ reason: "empty_backup_bundle" });
      error = "备份文件「" + filename + "」既没有可导入的流水，也没有任何分类 / 账户 / 规则元数据";
    }
    return { kind: "backup_v1", drafts, warnings, backupMetadata: metadata, error };
  }

  // ---- 格式 B：通用交易数组
  let items: unknown[] | null = null;
  if (Array.isArray(root)) {
    items = root;
  } else if (isPlainObject(root)) {
    if (Array.isArray(root.drafts)) {
      items = root.drafts;
    } else if (Array.isArray(root.transactions)) {
      items = root.transactions;
    }
  }
  if (items === null) {
    return {
      kind: "drafts_array",
      drafts: [],
      warnings,
      backupMetadata: null,
      error:
        "文件「" +
        filename +
        "」未包含交易数组：需要顶层数组、{ drafts: [...] } 或 { transactions: [...] }",
    };
  }

  const drafts: IngestDraft[] = [];
  items.forEach((item, index) => {
    const draft = parseGenericDraft(item, index + 1, warnings);
    if (draft !== null) {
      drafts.push(draft);
    }
  });

  let error: string | null = null;
  if (drafts.length === 0 && warnings.length === 0) {
    // 零静默回空：空数组必须显式告警 + 报错
    warnings.push({ reason: "empty_json_transactions" });
    error = "文件「" + filename + "」的交易数组为空，未解析出任何记录";
  }
  return { kind: "drafts_array", drafts, warnings, backupMetadata: null, error };
}

// ------------------------------------------------------------------ 幂等元数据还原规划

export interface PlannedCategoryCreate {
  /** 备份包中的原始分类 ID */
  backupId: string;
  name: string;
  txType: "expense" | "income";
  icon: string;
  color: string;
  sortOrder: number;
  /**
   * 父级引用：null = 一级分类；否则为「既有父分类 ID」或「本次待建父分类的备份 ID」。
   * 绝不携带无法解析的非法 parentId。
   */
  parentRef: { kind: "existing"; id: string } | { kind: "backup"; backupId: string } | null;
}

export interface PlannedRuleCreate {
  backupId: string;
  name: string;
  priority: number;
  merchantPattern: string;
  matchMode: RuleMatchMode;
  targetTxType: TxType | null;
  /** 备份包中的目标分类 ID（建立时必须再经完整 categoryIdMap 映射） */
  backupTargetCategoryId: string | null;
  enabled: boolean;
}

export interface BackupRestorePlan {
  parentsToCreate: PlannedCategoryCreate[];
  childrenToCreate: PlannedCategoryCreate[];
  accountsToCreate: BackupAccountInput[];
  rulesToCreate: PlannedRuleCreate[];
  initialCategoryIdMap: Map<string, string>;
  initialAccountIdMap: Map<string, string>;
  toCreateCount: number;
  skippedCount: number;
}

function topKey(txType: string, name: string): string {
  return txType + "::" + name.trim();
}

function childKey(parentId: string, txType: string, name: string): string {
  return parentId + "::" + txType + "::" + name.trim();
}

function accountKey(kind: string, name: string, last4: string): string {
  return kind + "::" + name.trim() + "::" + last4;
}

function ruleKey(
  matchMode: string,
  merchantPattern: string,
  targetTxType: string,
  targetCategoryKey: string,
): string {
  return matchMode + "::" + merchantPattern.trim() + "::" + targetTxType + "::" + targetCategoryKey;
}

/**
 * 幂等元数据还原规划器。
 *
 * 分类严格分两阶段：父级索引以「既有父分类 ∪ 本次待建父分类」为完整集合
 * （LESSONS.md「二级种子补建仅查本次新建父级映射」回归防线）。
 */
export function planBackupMetadataRestore(
  backup: JsonBackupMetadata,
  existing: {
    categories: ReadonlyArray<Category>;
    accounts: ReadonlyArray<Account>;
    rules: ReadonlyArray<ClassificationRule>;
  },
): BackupRestorePlan {
  const existingById = new Map<string, Category>();
  const existingTopByKey = new Map<string, Category>();
  const existingChildByKey = new Map<string, Category>();
  for (const category of existing.categories) {
    existingById.set(category.id, category);
    if (category.parentId === null) {
      existingTopByKey.set(topKey(category.txType, category.name), category);
    } else {
      existingChildByKey.set(childKey(category.parentId, category.txType, category.name), category);
    }
  }

  const initialCategoryIdMap = new Map<string, string>();
  const parentsToCreate: PlannedCategoryCreate[] = [];
  const childrenToCreate: PlannedCategoryCreate[] = [];
  let skippedCount = 0;

  const backupById = new Map<string, BackupCategoryInput>();
  for (const category of backup.categories) {
    backupById.set(category.id, category);
  }

  // ---- 第一阶段：一级父分类
  for (const category of backup.categories) {
    if (category.parentId !== null) {
      continue;
    }
    const byId = existingById.get(category.id);
    if (byId !== undefined) {
      initialCategoryIdMap.set(category.id, byId.id);
      skippedCount += 1;
      continue;
    }
    const byName = existingTopByKey.get(topKey(category.txType, category.name));
    if (byName !== undefined) {
      initialCategoryIdMap.set(category.id, byName.id);
      skippedCount += 1;
      continue;
    }
    parentsToCreate.push({
      backupId: category.id,
      name: category.name,
      txType: category.txType,
      icon: category.icon,
      color: category.color,
      sortOrder: category.sortOrder,
      parentRef: null,
    });
  }

  const parentIsPlanned = new Set(parentsToCreate.map((item) => item.backupId));

  // ---- 第二阶段：二级子分类（父级索引 = 既有 ∪ 本次待建）
  for (const category of backup.categories) {
    if (category.parentId === null) {
      continue;
    }
    const parentBackupId = category.parentId;

    const byId = existingById.get(category.id);
    if (byId !== undefined) {
      initialCategoryIdMap.set(category.id, byId.id);
      skippedCount += 1;
      continue;
    }

    // 父级解析：既有 ID（备份 ID 直接命中或同名命中）→ 待建备份 ID → 无法解析则跳过
    let parentRef: PlannedCategoryCreate["parentRef"] = null;
    const existingParent = existingById.get(parentBackupId);
    if (existingParent !== undefined) {
      parentRef = { kind: "existing", id: existingParent.id };
    } else {
      const mappedParentId = initialCategoryIdMap.get(parentBackupId);
      if (mappedParentId !== undefined) {
        parentRef = { kind: "existing", id: mappedParentId };
      } else if (parentIsPlanned.has(parentBackupId)) {
        parentRef = { kind: "backup", backupId: parentBackupId };
      }
    }

    if (parentRef === null) {
      // 父分类在备份与既有库中皆不存在：绝不传非法 parentId，安全跳过
      skippedCount += 1;
      continue;
    }

    if (parentRef.kind === "existing") {
      const byName = existingChildByKey.get(childKey(parentRef.id, category.txType, category.name));
      if (byName !== undefined) {
        initialCategoryIdMap.set(category.id, byName.id);
        skippedCount += 1;
        continue;
      }
    }

    childrenToCreate.push({
      backupId: category.id,
      name: category.name,
      txType: category.txType,
      icon: category.icon,
      color: category.color,
      sortOrder: category.sortOrder,
      parentRef,
    });
  }

  // ---- 账户
  const existingAccountIds = new Set<string>();
  const existingAccountByKey = new Map<string, Account>();
  for (const account of existing.accounts) {
    existingAccountIds.add(account.id);
    existingAccountByKey.set(accountKey(account.kind, account.name, account.last4), account);
  }

  const initialAccountIdMap = new Map<string, string>();
  const accountsToCreate: BackupAccountInput[] = [];
  for (const account of backup.accounts) {
    if (existingAccountIds.has(account.id)) {
      initialAccountIdMap.set(account.id, account.id);
      skippedCount += 1;
      continue;
    }
    const byKey = existingAccountByKey.get(accountKey(account.kind, account.name, account.last4));
    if (byKey !== undefined) {
      initialAccountIdMap.set(account.id, byKey.id);
      skippedCount += 1;
      continue;
    }
    accountsToCreate.push(account);
  }

  // ---- 分类规则
  const existingRuleIds = new Set<string>();
  const existingRuleKeys = new Set<string>();
  for (const rule of existing.rules) {
    existingRuleIds.add(rule.id);
    existingRuleKeys.add(
      ruleKey(rule.matchMode, rule.merchantPattern, rule.targetTxType ?? "", rule.targetCategoryId ?? ""),
    );
  }

  const rulesToCreate: PlannedRuleCreate[] = [];
  for (const rule of backup.classificationRules) {
    if (rule.targetCategoryId === null && rule.targetTxType === null) {
      // 双空规则无任何分类效果，安全跳过
      skippedCount += 1;
      continue;
    }
    if (existingRuleIds.has(rule.id)) {
      skippedCount += 1;
      continue;
    }
    const resolvedCategoryKey =
      rule.targetCategoryId === null
        ? ""
        : (initialCategoryIdMap.get(rule.targetCategoryId) ?? rule.targetCategoryId);
    const key = ruleKey(rule.matchMode, rule.merchantPattern, rule.targetTxType ?? "", resolvedCategoryKey);
    if (existingRuleKeys.has(key)) {
      skippedCount += 1;
      continue;
    }
    existingRuleKeys.add(key);
    rulesToCreate.push({
      backupId: rule.id,
      name: rule.name,
      priority: rule.priority,
      merchantPattern: rule.merchantPattern,
      matchMode: rule.matchMode,
      targetTxType: rule.targetTxType,
      backupTargetCategoryId: rule.targetCategoryId,
      enabled: rule.enabled,
    });
  }

  const toCreateCount =
    parentsToCreate.length + childrenToCreate.length + accountsToCreate.length + rulesToCreate.length;

  return {
    parentsToCreate,
    childrenToCreate,
    accountsToCreate,
    rulesToCreate,
    initialCategoryIdMap,
    initialAccountIdMap,
    toCreateCount,
    skippedCount,
  };
}

// ------------------------------------------------------------------ 引用重映射

/**
 * 纯函数：把草稿上的备份旧 ID 映射为当前库内有效 ID；
 * 映射后仍不存在的引用一律移除，避免 D1/SQLite `FOREIGN KEY constraint failed`。
 * 绝不修改入参数组与原草稿对象。
 */
export function remapDraftReferences(
  drafts: ReadonlyArray<IngestDraft>,
  maps: {
    categoryIdMap: ReadonlyMap<string, string>;
    accountIdMap: ReadonlyMap<string, string>;
  },
  validIds: {
    categoryIds: ReadonlySet<string>;
    accountIds: ReadonlySet<string>;
  },
): IngestDraft[] {
  return drafts.map((draft) => {
    const next: IngestDraft = { ...draft };

    const rawCategoryId = draft.categoryId;
    if (typeof rawCategoryId === "string" && rawCategoryId !== "") {
      const mapped = maps.categoryIdMap.get(rawCategoryId) ?? rawCategoryId;
      if (validIds.categoryIds.has(mapped)) {
        next.categoryId = mapped;
      } else {
        delete next.categoryId;
      }
    }

    const rawAccountId = draft.accountId;
    if (typeof rawAccountId === "string" && rawAccountId !== "") {
      const mapped = maps.accountIdMap.get(rawAccountId) ?? rawAccountId;
      if (validIds.accountIds.has(mapped)) {
        next.accountId = mapped;
      } else {
        delete next.accountId;
      }
    }

    return next;
  });
}
