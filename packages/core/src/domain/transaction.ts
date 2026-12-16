import type { MergedSourceRecord } from "../ingestion/reconciler.ts";

export type TxDirection = "out" | "in";

/**
 * 交易类型（统计语义）：
 * - expense: 日常消费支出（计入支出统计）
 * - income: 真实收入（计入收入统计）
 * - transfer: 内部转账 / 信用卡还款（默认不计入消费统计）
 * - refund: 退款 / 报销冲抵
 */
export type TxType = "expense" | "income" | "transfer" | "refund";

export type TxStatus = "confirmed" | "pending_review" | "archived";

export type SourceType =
  | "manual_web"
  | "ios_shortcut_manual"
  | "ios_shortcut_ocr"
  | "ios_shortcut_sms"
  | "wechat_csv"
  | "alipay_csv"
  | "bank_csv"
  | "bank_email"
  | "webhook_custom";

/** 外部输入经解析标准化后的入账草稿（尚未落库） */
export interface IngestDraft {
  sourceType: SourceType;
  /** 官方交易单号或来源侧稳定 ID（CSV 导入通常具备，优先用于幂等指纹） */
  sourceRef?: string;
  /** ISO-8601 时间字符串（含时区偏移） */
  occurredAt: string;
  /** 金额（整型分，始终为正整数；收支方向由 direction 决定） */
  amountCents: number;
  currency: string;
  direction: TxDirection;
  txType: TxType;
  merchant: string;
  /** 账户提示（来源侧线索，尚未绑定到 accounts.id） */
  accountHint?: string;
  /** 分类提示（来源侧线索，尚未绑定到 categories.id） */
  categoryHint?: string;
  /** 直接绑定的账户 ID（写入 transactions.account_id） */
  accountId?: string;
  /** 直接绑定的分类 ID（写入 transactions.category_id） */
  categoryId?: string;
  note?: string;
  /** 原始文本或行快照，便于待确认收件箱核对与可逆追溯 */
  rawPayload?: string;
}

/** 账本中持久化的交易流水 */
export interface Transaction {
  id: string;
  sourceHash: string;
  sourceType: SourceType;
  sourceRef: string | null;
  occurredAt: string;
  amountCents: number;
  currency: string;
  direction: TxDirection;
  txType: TxType;
  status: TxStatus;
  accountId: string | null;
  categoryId: string | null;
  merchant: string;
  note: string;
  rawPayload: string | null;
  importBatchId: string | null;
  createdAt: string;
  updatedAt: string;
  /** 账户提示（来源侧线索，尚未绑定到 accounts.id） */
  accountHint?: string | null;
  /** 分类提示（来源侧线索，尚未绑定到 categories.id） */
  categoryHint?: string | null;
  /** 可逆追溯：所有合并进本条流水的原始来源记录 */
  mergedSources?: MergedSourceRecord[];
  /** 若曾把银行泛型网关商户补全为真实商户，记录补强前原值 */
  enrichedFromMerchant?: string | null;
  /** 存在多条歧义候选时记录疑似重复目标 ID */
  possibleDuplicateIds?: string[];
  /** 待确认收件箱的裁决原因 */
  reviewReason?: string | null;
}

/** 导入批次记录（import_batches 表） */
export interface ImportBatchRecord {
  id: string;
  sourceType: SourceType;
  filename: string;
  totalCount: number;
  insertedCount: number;
  skippedCount: number;
  mergedCount: number;
  createdAt: string;
}

/** Webhook Bearer Token 摘要（绝不含明文与 tokenHash） */
export interface WebhookTokenSummary {
  id: string;
  label: string;
  tokenPrefix: string;
  isRevoked: boolean;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

/** 服务端 Session 记录（仅存 token 杂凑） */
export interface SessionRecord {
  id: string;
  tokenHash: string;
  expiresAt: string;
  createdAt: string;
}

/** 账户类型（accounts.kind） */
export type AccountKind =
  | "cash"
  | "wechat"
  | "alipay"
  | "debit_card"
  | "credit_card"
  | "other";

/** 账户（accounts 表） */
export interface Account {
  id: string;
  name: string;
  kind: AccountKind;
  institution: string;
  last4: string;
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 分类匹配模式 */
export type RuleMatchMode = "contains" | "regex" | "exact";

/** 分类（categories 表） */
export interface Category {
  id: string;
  parentId: string | null;
  name: string;
  txType: "expense" | "income";
  icon: string;
  color: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

/** 商户自动分类规则（classification_rules 表） */
export interface ClassificationRule {
  id: string;
  name: string;
  priority: number;
  merchantPattern: string;
  matchMode: RuleMatchMode;
  targetTxType: TxType | null;
  targetCategoryId: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 规则命中结果 */
export interface ClassificationMatch {
  ruleId: string;
  ruleName: string;
  targetCategoryId: string | null;
  targetTxType: TxType | null;
}
