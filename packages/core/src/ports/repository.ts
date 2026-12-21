import type {
  Account,
  Category,
  ClassificationRule,
  ImportBatchRecord,
  SessionRecord,
  SourceType,
  Transaction,
  TxDirection,
  TxStatus,
  TxType,
  WebhookTokenSummary,
} from "../domain/transaction.ts";
import type { MerchantCategoryStat } from "../ingestion/history-classifier.ts";

export interface TransactionFilter {
  from?: string;
  to?: string;
  status?: TxStatus;
  txType?: TxType;
  categoryId?: string;
  /** 按多个分类 ID 过滤（参数化 IN (...)；空数组视为无结果） */
  categoryIds?: string[];
  accountId?: string;
  keyword?: string;
  /** 按来源类型筛选（source_type = ?） */
  sourceType?: SourceType;
  /**
   * 仅筛 category_id IS NULL 的流水；
   * 若未显式指定 status，同时排除 status != 'archived'。
   */
  uncategorizedOnly?: boolean;
  /** 显式排除 status = 'archived'（仅在未显式指定 status 时生效） */
  excludeArchived?: boolean;
  limit?: number;
  offset?: number;
}

export interface UpsertIngestResult {
  action: "inserted" | "skipped_duplicate" | "merged_draft";
  transaction: Transaction;
}

export interface WindowCandidateQuery {
  direction: TxDirection;
  amountCents: number;
  currency: string;
  /** 放宽后的窗口下界（ISO-8601） */
  fromIso: string;
  /** 放宽后的窗口上界（ISO-8601） */
  toIso: string;
}

export interface ImportBatchStatsUpdate {
  id: string;
  totalCount: number;
  insertedCount: number;
  skippedCount: number;
  mergedCount: number;
}

/**
 * 持久化仓储接缝：
 * 生产环境由 Cloudflare D1 适配器实现，离线运行与单测由本地 SQLite / 内存适配器实现。
 */
export interface LedgerRepository {
  findBySourceHash(sourceHash: string): Promise<Transaction | null>;
  insertTransaction(tx: Transaction): Promise<void>;
  listTransactions(filter: TransactionFilter): Promise<Transaction[]>;

  getTransactionById(id: string): Promise<Transaction | null>;
  findWindowCandidates(params: WindowCandidateQuery): Promise<Transaction[]>;
  updateTransaction(tx: Transaction): Promise<void>;
  countTransactions(filter: TransactionFilter): Promise<number>;

  insertImportBatch(batch: ImportBatchRecord): Promise<void>;
  /** 可选：回写批次统计（未实现的适配器可省略） */
  updateImportBatchStats?(stats: ImportBatchStatsUpdate): Promise<void>;

  createSession(session: { id: string; tokenHash: string; expiresAt: string; createdAt: string }): Promise<void>;
  findValidSessionByHash(tokenHash: string, nowIso: string): Promise<SessionRecord | null>;
  deleteSessionByHash(tokenHash: string): Promise<void>;

  createWebhookToken(token: {
    id: string;
    label: string;
    tokenHash: string;
    tokenPrefix: string;
    createdAt: string;
  }): Promise<void>;
  listWebhookTokens(): Promise<WebhookTokenSummary[]>;
  findActiveWebhookTokenByHash(tokenHash: string): Promise<{ id: string; label: string } | null>;
  touchWebhookTokenUsage(id: string, nowIso: string): Promise<void>;
  revokeWebhookToken(id: string, nowIso: string): Promise<boolean>;
  revokeAllWebhookTokens(nowIso: string): Promise<number>;

  // ---- 分类与自动分类规则（可选接缝：既有内存 mock 未实现时不致破坏） ----
  createCategory?(category: Category): Promise<void>;
  listCategories?(): Promise<Category[]>;
  getCategoryById?(id: string): Promise<Category | null>;

  createClassificationRule?(rule: ClassificationRule): Promise<void>;
  listClassificationRules?(options?: { enabledOnly?: boolean }): Promise<ClassificationRule[]>;
  getClassificationRuleById?(id: string): Promise<ClassificationRule | null>;
  updateClassificationRule?(rule: ClassificationRule): Promise<void>;
  deleteClassificationRule?(id: string): Promise<boolean>;

  /** 仅 category_id IS NULL AND status != 'archived' 的流水 */
  listUncategorizedTransactions?(): Promise<Transaction[]>;

  /** 聚合历史已分类流水的商户×分类×交易类型统计，供自动分类使用 */
  listMerchantCategoryStats?(): Promise<MerchantCategoryStat[]>;

  // ---- 分类编辑 / 删除与多账户 CRUD（M2-A，全部可选以兼容既有内存 mock） ----
  updateCategory?(category: Category): Promise<void>;
  deleteCategory?(id: string): Promise<boolean>;

  createAccount?(account: Account): Promise<void>;
  listAccounts?(options?: { includeArchived?: boolean }): Promise<Account[]>;
  getAccountById?(id: string): Promise<Account | null>;
  updateAccount?(account: Account): Promise<void>;
  deleteAccount?(id: string): Promise<boolean>;

  /** 手动合并后把被归档流水的来源指纹改指向主交易，保证重汇时幂等命中主交易 */
  reassignSourceHashes?(fromTransactionId: string, toTransactionId: string): Promise<void>;

  /** 全量导出用：忽略 limit/offset 的完整流水列表（未实现的适配器可省略） */
  listAllTransactions?(filter?: Omit<TransactionFilter, "limit" | "offset">): Promise<Transaction[]>;

  /** 导入批次历史（按 created_at DESC） */
  listImportBatches?(limit?: number): Promise<ImportBatchRecord[]>;

  /** 永久删除单笔流水并同步释放来源指纹（未实现的适配器可省略） */
  deleteTransaction?(id: string): Promise<boolean>;
}
