import type {
  Account,
  Category,
  ClassificationRule,
  ImportBatchRecord,
  LedgerRepository,
  MerchantCategoryStat,
  SessionRecord,
  Transaction,
  TransactionFilter,
  TxDirection,
  TxStatus,
  TxType,
  WebhookTokenSummary,
  WindowCandidateQuery,
} from "@ledger/core";
import type { SqlExecutor } from "./sql-executor.ts";

type Row = Record<string, unknown>;

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number") {
    return value;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseJsonArray<T>(value: unknown): T[] {
  if (typeof value !== "string" || value.trim() === "") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function mapTransaction(row: Row): Transaction {
  return {
    id: asString(row.id),
    sourceHash: asString(row.source_hash),
    sourceType: asString(row.source_type) as Transaction["sourceType"],
    sourceRef: asNullableString(row.source_ref),
    occurredAt: asString(row.occurred_at),
    amountCents: asNumber(row.amount_cents),
    currency: asString(row.currency, "CNY"),
    direction: asString(row.direction) as TxDirection,
    txType: asString(row.tx_type) as TxType,
    status: asString(row.status) as TxStatus,
    accountId: asNullableString(row.account_id),
    categoryId: asNullableString(row.category_id),
    merchant: asString(row.merchant),
    note: asString(row.note),
    rawPayload: asNullableString(row.raw_payload),
    importBatchId: asNullableString(row.import_batch_id),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    accountHint: asNullableString(row.account_hint),
    categoryHint: asNullableString(row.category_hint),
    mergedSources: parseJsonArray(row.merged_sources_json),
    enrichedFromMerchant: asNullableString(row.enriched_from_merchant),
    possibleDuplicateIds: parseJsonArray<string>(row.possible_duplicate_ids_json),
    reviewReason: asNullableString(row.review_reason),
  };
}

const TX_COLUMNS = [
  "id",
  "source_hash",
  "source_type",
  "source_ref",
  "occurred_at",
  "amount_cents",
  "currency",
  "direction",
  "tx_type",
  "status",
  "account_id",
  "category_id",
  "merchant",
  "note",
  "raw_payload",
  "import_batch_id",
  "account_hint",
  "category_hint",
  "merged_sources_json",
  "enriched_from_merchant",
  "possible_duplicate_ids_json",
  "review_reason",
  "created_at",
  "updated_at",
] as const;

function txParams(tx: Transaction): unknown[] {
  return [
    tx.id,
    tx.sourceHash,
    tx.sourceType,
    tx.sourceRef,
    tx.occurredAt,
    tx.amountCents,
    tx.currency,
    tx.direction,
    tx.txType,
    tx.status,
    tx.accountId,
    tx.categoryId,
    tx.merchant,
    tx.note,
    tx.rawPayload,
    tx.importBatchId,
    tx.accountHint ?? null,
    tx.categoryHint ?? null,
    JSON.stringify(tx.mergedSources ?? []),
    tx.enrichedFromMerchant ?? null,
    JSON.stringify(tx.possibleDuplicateIds ?? []),
    tx.reviewReason ?? null,
    tx.createdAt,
    tx.updatedAt,
  ];
}

function mapCategory(row: Row): Category {
  return {
    id: asString(row.id),
    parentId: asNullableString(row.parent_id),
    name: asString(row.name),
    txType: asString(row.tx_type) as Category["txType"],
    icon: asString(row.icon),
    color: asString(row.color),
    sortOrder: asNumber(row.sort_order, 0),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapAccount(row: Row): Account {
  return {
    id: asString(row.id),
    name: asString(row.name),
    kind: asString(row.kind) as Account["kind"],
    institution: asString(row.institution),
    last4: asString(row.last4),
    isArchived: asNumber(row.is_archived, 0) === 1,
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapRule(row: Row): ClassificationRule {
  return {
    id: asString(row.id),
    name: asString(row.name),
    priority: asNumber(row.priority, 100),
    merchantPattern: asString(row.merchant_pattern),
    matchMode: asString(row.match_mode) as ClassificationRule["matchMode"],
    targetTxType: asNullableString(row.target_tx_type) as ClassificationRule["targetTxType"],
    targetCategoryId: asNullableString(row.target_category_id),
    enabled: asNumber(row.enabled, 0) === 1,
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function buildWhere(filter: TransactionFilter): { clause: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];

  // 跨时区安全：occurred_at 可能混存 +08:00 与 Z，纯字典序比较会漏查/错排，
  // 一律折算为儒略日做真实时间比较。
  if (filter.from) {
    conditions.push("julianday(occurred_at) >= julianday(?)");
    params.push(filter.from);
  }
  if (filter.to) {
    conditions.push("julianday(occurred_at) <= julianday(?)");
    params.push(filter.to);
  }
  if (filter.status) {
    conditions.push("status = ?");
    params.push(filter.status);
  }
  if (filter.txType) {
    conditions.push("tx_type = ?");
    params.push(filter.txType);
  }
  if (filter.categoryId) {
    conditions.push("category_id = ?");
    params.push(filter.categoryId);
  }
  if (filter.categoryIds !== undefined) {
    if (filter.categoryIds.length === 0) {
      conditions.push("1 = 0");
    } else {
      conditions.push(`category_id IN (${filter.categoryIds.map(() => "?").join(", ")})`);
      params.push(...filter.categoryIds);
    }
  }
  if (filter.accountId) {
    conditions.push("account_id = ?");
    params.push(filter.accountId);
  }
  if (filter.sourceType) {
    conditions.push("source_type = ?");
    params.push(filter.sourceType);
  }
  if (filter.excludeArchived === true && !filter.status) {
    conditions.push("status != 'archived'");
  }
  if (filter.uncategorizedOnly === true) {
    conditions.push("category_id IS NULL");
    if (!filter.status) {
      conditions.push("status != 'archived'");
    }
  }
  if (filter.keyword) {
    conditions.push("(merchant LIKE ? OR note LIKE ?)");
    const like = `%${filter.keyword}%`;
    params.push(like, like);
  }

  return {
    clause: conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "",
    params,
  };
}

/**
 * 统一 SQL 仓储：D1 与本地 SQLite 共用同一份 SQL（全部参数化绑定，零字符串拼接注入面）。
 */
export class SqlLedgerRepository implements LedgerRepository {
  private readonly executor: SqlExecutor;

  constructor(executor: SqlExecutor) {
    this.executor = executor;
  }

  private async syncSourceHashes(tx: Transaction): Promise<void> {
    const createdAt = tx.createdAt;
    await this.executor.run(
      "INSERT OR IGNORE INTO transaction_source_hashes (source_hash, transaction_id, source_type, created_at) VALUES (?, ?, ?, ?)",
      [tx.sourceHash, tx.id, tx.sourceType, createdAt],
    );
    for (const source of tx.mergedSources ?? []) {
      await this.executor.run(
        "INSERT OR IGNORE INTO transaction_source_hashes (source_hash, transaction_id, source_type, created_at) VALUES (?, ?, ?, ?)",
        [source.sourceHash, tx.id, source.sourceType, createdAt],
      );
    }
  }

  async findBySourceHash(sourceHash: string): Promise<Transaction | null> {
    const viaIndex = await this.executor.first<Row>(
      "SELECT t.* FROM transactions t INNER JOIN transaction_source_hashes h ON h.transaction_id = t.id WHERE h.source_hash = ?",
      [sourceHash],
    );
    if (viaIndex) {
      return mapTransaction(viaIndex);
    }
    const fallback = await this.executor.first<Row>(
      "SELECT * FROM transactions WHERE source_hash = ?",
      [sourceHash],
    );
    return fallback ? mapTransaction(fallback) : null;
  }

  async getTransactionById(id: string): Promise<Transaction | null> {
    const row = await this.executor.first<Row>("SELECT * FROM transactions WHERE id = ?", [id]);
    return row ? mapTransaction(row) : null;
  }

  async insertTransaction(tx: Transaction): Promise<void> {
    const placeholders = TX_COLUMNS.map(() => "?").join(", ");
    await this.executor.run(
      `INSERT INTO transactions (${TX_COLUMNS.join(", ")}) VALUES (${placeholders})`,
      txParams(tx),
    );
    await this.syncSourceHashes(tx);
  }

  async updateTransaction(tx: Transaction): Promise<void> {
    const assignments = TX_COLUMNS.filter((column) => column !== "id")
      .map((column) => `${column} = ?`)
      .join(", ");
    const params = txParams(tx).slice(1);
    await this.executor.run(`UPDATE transactions SET ${assignments} WHERE id = ?`, [
      ...params,
      tx.id,
    ]);
    await this.syncSourceHashes(tx);
  }

  async findWindowCandidates(query: WindowCandidateQuery): Promise<Transaction[]> {
    const rows = await this.executor.all<Row>(
      "SELECT * FROM transactions WHERE direction = ? AND amount_cents = ? AND currency = ? AND status != 'archived' AND occurred_at >= ? AND occurred_at <= ? ORDER BY occurred_at DESC, created_at DESC",
      [query.direction, query.amountCents, query.currency, query.fromIso, query.toIso],
    );
    return rows.map(mapTransaction);
  }

  async listTransactions(filter: TransactionFilter): Promise<Transaction[]> {
    const { clause, params } = buildWhere(filter);
    const limit = filter.limit ?? 50;
    const offset = filter.offset ?? 0;
    const rows = await this.executor.all<Row>(
      `SELECT * FROM transactions${clause} ORDER BY julianday(occurred_at) DESC, created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    return rows.map(mapTransaction);
  }

  /** 全量导出：不设 LIMIT，排序与 listTransactions 完全一致（julianday 跨时区安全）。 */
  async listAllTransactions(
    filter: Omit<TransactionFilter, "limit" | "offset"> = {},
  ): Promise<Transaction[]> {
    const { clause, params } = buildWhere(filter);
    const rows = await this.executor.all<Row>(
      `SELECT * FROM transactions${clause} ORDER BY julianday(occurred_at) DESC, created_at DESC`,
      params,
    );
    return rows.map(mapTransaction);
  }

  async listImportBatches(limit = 50): Promise<ImportBatchRecord[]> {
    const rows = await this.executor.all<Row>(
      "SELECT * FROM import_batches ORDER BY created_at DESC LIMIT ?",
      [limit],
    );
    return rows.map((row) => ({
      id: asString(row.id),
      sourceType: asString(row.source_type) as ImportBatchRecord["sourceType"],
      filename: asString(row.filename),
      totalCount: asNumber(row.total_count, 0),
      insertedCount: asNumber(row.inserted_count, 0),
      skippedCount: asNumber(row.skipped_count, 0),
      mergedCount: asNumber(row.merged_count, 0),
      createdAt: asString(row.created_at),
    }));
  }

  async countTransactions(filter: TransactionFilter): Promise<number> {
    const { clause, params } = buildWhere(filter);
    const row = await this.executor.first<Row>(
      `SELECT COUNT(*) AS total FROM transactions${clause}`,
      params,
    );
    return asNumber(row?.total, 0);
  }

  async insertImportBatch(batch: ImportBatchRecord): Promise<void> {
    await this.executor.run(
      "INSERT INTO import_batches (id, source_type, filename, total_count, inserted_count, skipped_count, merged_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        batch.id,
        batch.sourceType,
        batch.filename,
        batch.totalCount,
        batch.insertedCount,
        batch.skippedCount,
        batch.mergedCount,
        batch.createdAt,
      ],
    );
  }

  async updateImportBatchStats(stats: {
    id: string;
    totalCount: number;
    insertedCount: number;
    skippedCount: number;
    mergedCount: number;
  }): Promise<void> {
    await this.executor.run(
      "UPDATE import_batches SET total_count = ?, inserted_count = ?, skipped_count = ?, merged_count = ? WHERE id = ?",
      [
        stats.totalCount,
        stats.insertedCount,
        stats.skippedCount,
        stats.mergedCount,
        stats.id,
      ],
    );
  }

  async createSession(session: {
    id: string;
    tokenHash: string;
    expiresAt: string;
    createdAt: string;
  }): Promise<void> {
    await this.executor.run(
      "INSERT INTO sessions (id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)",
      [session.id, session.tokenHash, session.expiresAt, session.createdAt],
    );
  }

  async findValidSessionByHash(tokenHash: string, nowIso: string): Promise<SessionRecord | null> {
    const row = await this.executor.first<Row>(
      "SELECT id, token_hash, expires_at, created_at FROM sessions WHERE token_hash = ? AND expires_at > ?",
      [tokenHash, nowIso],
    );
    if (!row) {
      return null;
    }
    return {
      id: asString(row.id),
      tokenHash: asString(row.token_hash),
      expiresAt: asString(row.expires_at),
      createdAt: asString(row.created_at),
    };
  }

  async deleteSessionByHash(tokenHash: string): Promise<void> {
    await this.executor.run("DELETE FROM sessions WHERE token_hash = ?", [tokenHash]);
  }

  async createWebhookToken(token: {
    id: string;
    label: string;
    tokenHash: string;
    tokenPrefix: string;
    createdAt: string;
  }): Promise<void> {
    await this.executor.run(
      "INSERT INTO webhook_tokens (id, label, token_hash, token_prefix, is_revoked, created_at) VALUES (?, ?, ?, ?, 0, ?)",
      [token.id, token.label, token.tokenHash, token.tokenPrefix, token.createdAt],
    );
  }

  async listWebhookTokens(): Promise<WebhookTokenSummary[]> {
    const rows = await this.executor.all<Row>(
      "SELECT id, label, token_prefix, is_revoked, created_at, revoked_at, last_used_at FROM webhook_tokens ORDER BY created_at DESC",
    );
    return rows.map((row) => ({
      id: asString(row.id),
      label: asString(row.label),
      tokenPrefix: asString(row.token_prefix),
      isRevoked: asNumber(row.is_revoked, 0) === 1,
      createdAt: asString(row.created_at),
      revokedAt: asNullableString(row.revoked_at),
      lastUsedAt: asNullableString(row.last_used_at),
    }));
  }

  async findActiveWebhookTokenByHash(
    tokenHash: string,
  ): Promise<{ id: string; label: string } | null> {
    const row = await this.executor.first<Row>(
      "SELECT id, label FROM webhook_tokens WHERE token_hash = ? AND is_revoked = 0",
      [tokenHash],
    );
    if (!row) {
      return null;
    }
    return { id: asString(row.id), label: asString(row.label) };
  }

  async touchWebhookTokenUsage(id: string, nowIso: string): Promise<void> {
    await this.executor.run("UPDATE webhook_tokens SET last_used_at = ? WHERE id = ?", [
      nowIso,
      id,
    ]);
  }

  async revokeWebhookToken(id: string, nowIso: string): Promise<boolean> {
    const row = await this.executor.first<Row>(
      "SELECT id FROM webhook_tokens WHERE id = ? AND is_revoked = 0",
      [id],
    );
    if (!row) {
      return false;
    }
    await this.executor.run(
      "UPDATE webhook_tokens SET is_revoked = 1, revoked_at = ? WHERE id = ?",
      [nowIso, id],
    );
    return true;
  }

  async createCategory(category: Category): Promise<void> {
    await this.executor.run(
      "INSERT INTO categories (id, parent_id, name, tx_type, icon, color, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        category.id,
        category.parentId,
        category.name,
        category.txType,
        category.icon,
        category.color,
        category.sortOrder,
        category.createdAt,
        category.updatedAt,
      ],
    );
  }

  async listCategories(): Promise<Category[]> {
    const rows = await this.executor.all<Row>(
      "SELECT * FROM categories ORDER BY sort_order ASC, created_at ASC, id ASC",
    );
    return rows.map(mapCategory);
  }

  async getCategoryById(id: string): Promise<Category | null> {
    const row = await this.executor.first<Row>("SELECT * FROM categories WHERE id = ?", [id]);
    return row ? mapCategory(row) : null;
  }

  async createClassificationRule(rule: ClassificationRule): Promise<void> {
    await this.executor.run(
      "INSERT INTO classification_rules (id, name, priority, merchant_pattern, match_mode, target_tx_type, target_category_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        rule.id,
        rule.name,
        rule.priority,
        rule.merchantPattern,
        rule.matchMode,
        rule.targetTxType,
        rule.targetCategoryId,
        rule.enabled ? 1 : 0,
        rule.createdAt,
        rule.updatedAt,
      ],
    );
  }

  async listClassificationRules(options: { enabledOnly?: boolean } = {}): Promise<ClassificationRule[]> {
    const clause = options.enabledOnly ? " WHERE enabled = 1" : "";
    const rows = await this.executor.all<Row>(
      `SELECT * FROM classification_rules${clause} ORDER BY priority ASC, created_at ASC, id ASC`,
    );
    return rows.map(mapRule);
  }

  async getClassificationRuleById(id: string): Promise<ClassificationRule | null> {
    const row = await this.executor.first<Row>("SELECT * FROM classification_rules WHERE id = ?", [
      id,
    ]);
    return row ? mapRule(row) : null;
  }

  async updateClassificationRule(rule: ClassificationRule): Promise<void> {
    await this.executor.run(
      "UPDATE classification_rules SET name = ?, priority = ?, merchant_pattern = ?, match_mode = ?, target_tx_type = ?, target_category_id = ?, enabled = ?, updated_at = ? WHERE id = ?",
      [
        rule.name,
        rule.priority,
        rule.merchantPattern,
        rule.matchMode,
        rule.targetTxType,
        rule.targetCategoryId,
        rule.enabled ? 1 : 0,
        rule.updatedAt,
        rule.id,
      ],
    );
  }

  async deleteClassificationRule(id: string): Promise<boolean> {
    const row = await this.executor.first<Row>("SELECT id FROM classification_rules WHERE id = ?", [
      id,
    ]);
    if (!row) {
      return false;
    }
    await this.executor.run("DELETE FROM classification_rules WHERE id = ?", [id]);
    return true;
  }

  async listUncategorizedTransactions(): Promise<Transaction[]> {
    const rows = await this.executor.all<Row>(
      "SELECT * FROM transactions WHERE category_id IS NULL AND status != 'archived' ORDER BY occurred_at ASC, created_at ASC, id ASC",
    );
    return rows.map(mapTransaction);
  }

  async listMerchantCategoryStats(): Promise<MerchantCategoryStat[]> {
    const rows = await this.executor.all<Row>(
      "SELECT merchant, category_id, tx_type, COUNT(*) AS cnt, MAX(occurred_at) AS last_occurred_at FROM transactions WHERE category_id IS NOT NULL AND status != 'archived' AND TRIM(merchant) != '' GROUP BY merchant, category_id, tx_type",
    );
    return rows.map((row) => ({
      merchant: asString(row.merchant),
      categoryId: asString(row.category_id),
      txType: asString(row.tx_type) as TxType,
      count: asNumber(row.cnt, 0),
      lastOccurredAt: asString(row.last_occurred_at),
    }));
  }

  async updateCategory(category: Category): Promise<void> {
    await this.executor.run(
      "UPDATE categories SET parent_id = ?, name = ?, tx_type = ?, icon = ?, color = ?, sort_order = ?, updated_at = ? WHERE id = ?",
      [
        category.parentId,
        category.name,
        category.txType,
        category.icon,
        category.color,
        category.sortOrder,
        category.updatedAt,
        category.id,
      ],
    );
  }

  /**
   * 删除分类：显式解除所有引用（不依赖 PRAGMA foreign_keys 是否启用，行为完全一致）。
   */
  async deleteCategory(id: string): Promise<boolean> {
    const row = await this.executor.first<Row>("SELECT id FROM categories WHERE id = ?", [id]);
    if (!row) {
      return false;
    }
    await this.executor.run("UPDATE categories SET parent_id = NULL WHERE parent_id = ?", [id]);
    await this.executor.run("UPDATE transactions SET category_id = NULL WHERE category_id = ?", [
      id,
    ]);
    await this.executor.run(
      "UPDATE classification_rules SET target_category_id = NULL WHERE target_category_id = ?",
      [id],
    );
    // 防止出现「分类与 txType 双目标皆空」的启用规则
    await this.executor.run(
      "UPDATE classification_rules SET enabled = 0 WHERE target_category_id IS NULL AND target_tx_type IS NULL",
    );
    await this.executor.run("DELETE FROM categories WHERE id = ?", [id]);
    return true;
  }

  async createAccount(account: Account): Promise<void> {
    await this.executor.run(
      "INSERT INTO accounts (id, name, kind, institution, last4, is_archived, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        account.id,
        account.name,
        account.kind,
        account.institution,
        account.last4,
        account.isArchived ? 1 : 0,
        account.createdAt,
        account.updatedAt,
      ],
    );
  }

  async listAccounts(options: { includeArchived?: boolean } = {}): Promise<Account[]> {
    const includeArchived = options.includeArchived ?? true;
    const clause = includeArchived ? "" : " WHERE is_archived = 0";
    const rows = await this.executor.all<Row>(
      `SELECT * FROM accounts${clause} ORDER BY is_archived ASC, created_at ASC, id ASC`,
    );
    return rows.map(mapAccount);
  }

  async getAccountById(id: string): Promise<Account | null> {
    const row = await this.executor.first<Row>("SELECT * FROM accounts WHERE id = ?", [id]);
    return row ? mapAccount(row) : null;
  }

  async updateAccount(account: Account): Promise<void> {
    await this.executor.run(
      "UPDATE accounts SET name = ?, kind = ?, institution = ?, last4 = ?, is_archived = ?, updated_at = ? WHERE id = ?",
      [
        account.name,
        account.kind,
        account.institution,
        account.last4,
        account.isArchived ? 1 : 0,
        account.updatedAt,
        account.id,
      ],
    );
  }

  async deleteAccount(id: string): Promise<boolean> {
    const row = await this.executor.first<Row>("SELECT id FROM accounts WHERE id = ?", [id]);
    if (!row) {
      return false;
    }
    await this.executor.run("UPDATE transactions SET account_id = NULL WHERE account_id = ?", [id]);
    await this.executor.run("DELETE FROM accounts WHERE id = ?", [id]);
    return true;
  }

  /**
   * 永久删除单笔流水：显式先清来源指纹再删主表（不依赖 PRAGMA foreign_keys 是否启用，行为一致）。
   * 删除后该交易的 source_hash 彻底释放，允许重新导入误删或测试账单。
   */
  async deleteTransaction(id: string): Promise<boolean> {
    const row = await this.executor.first<Row>("SELECT id FROM transactions WHERE id = ?", [id]);
    if (!row) {
      return false;
    }
    await this.executor.run("DELETE FROM transaction_source_hashes WHERE transaction_id = ?", [id]);
    await this.executor.run("DELETE FROM transactions WHERE id = ?", [id]);
    return true;
  }

  async reassignSourceHashes(fromTransactionId: string, toTransactionId: string): Promise<void> {
    await this.executor.run(
      "UPDATE transaction_source_hashes SET transaction_id = ? WHERE transaction_id = ?",
      [toTransactionId, fromTransactionId],
    );
  }

  async revokeAllWebhookTokens(nowIso: string): Promise<number> {
    const rows = await this.executor.all<Row>(
      "SELECT id FROM webhook_tokens WHERE is_revoked = 0",
    );
    await this.executor.run(
      "UPDATE webhook_tokens SET is_revoked = 1, revoked_at = ? WHERE is_revoked = 0",
      [nowIso],
    );
    return rows.length;
  }
}
