import type {
  Category,
  ClassificationRule,
  IngestDraft,
  Transaction,
  TxType,
} from "../domain/transaction.ts";
import type { LedgerRepository } from "../ports/repository.ts";
import type { TextLlmClassifier } from "../ports/llm-classifier.ts";
import { classifyMerchant } from "./classifier.ts";
import { classifyByHistory, type MerchantCategoryStat } from "./history-classifier.ts";
import { computeSourceHash } from "./fingerprint.ts";
import {
  reconcileIngestDrafts,
  type ReconciledTransaction,
  type ReconcileStats,
} from "./reconciler.ts";

export type IngestAction =
  | "inserted"
  | "skipped_duplicate"
  | "merged_draft"
  | "flagged_pending_review";

export interface IngestDraftOutcome {
  index: number;
  sourceHash: string;
  action: IngestAction;
  transactionId: string | null;
}

/** 预览行：与落库编排共用同一份判定结果（单一事实来源）。 */
export interface IngestPreviewItem {
  index: number;
  sourceHash: string;
  action: IngestAction;
  matchedTransactionId: string | null;
  enrichedFromMerchant: string | null;
  finalMerchant: string;
  suggestedCategoryId: string | null;
  suggestedTxType: TxType;
  possibleDuplicateIds: string[];
}

export interface IngestPreviewResult {
  stats: ReconcileStats;
  items: IngestPreviewItem[];
}

export interface IngestServiceOptions {
  windowMinutes?: number;
  importBatchId?: string | null;
  now?: () => string;
  /** 是否在入账时自动套用启用中的分类规则（默认 true） */
  autoClassify?: boolean;
  /** 可选 BYOK LLM 兜底（规则未命中时才调用；任何失败都不得中断入账） */
  llmClassifier?: TextLlmClassifier | null;
  /** LLM 建议的最低置信度（默认 0.75） */
  llmMinConfidence?: number;
}

const DEFAULT_LLM_MIN_CONFIDENCE = 0.75;

export interface IngestServiceResult {
  stats: ReconcileStats;
  transactions: Transaction[];
  actions: IngestDraftOutcome[];
}

const DEFAULT_WINDOW_MINUTES = 10;
/**
 * SQL 侧窗口放宽量：occurred_at 以字符串字典序比较，
 * 而来源可能带 +08:00 / Z 等不同时区偏移，字典序与真实时间可相差最多 14 小时。
 * 因此 SQL 只做「方向 + 金额 + 币种 + 放宽 ±24h」的初筛，
 * 精确的 ±windowMinutes 判定一律交给 reconcileIngestDrafts 的 Date.parse() 比对。
 */
const SQL_WIDEN_MS = 24 * 60 * 60 * 1000;

function toSeed(tx: Transaction): ReconciledTransaction {
  return {
    id: tx.id,
    sourceHash: tx.sourceHash,
    sourceType: tx.sourceType,
    sourceRef: tx.sourceRef,
    occurredAt: tx.occurredAt,
    amountCents: tx.amountCents,
    currency: tx.currency,
    direction: tx.direction,
    txType: tx.txType,
    status: tx.status,
    merchant: tx.merchant,
    accountHint: tx.accountHint ?? null,
    categoryHint: tx.categoryHint ?? null,
    note: tx.note,
    rawPayload: tx.rawPayload,
    mergedSources: (tx.mergedSources ?? []).map((source) => ({ ...source })),
    enrichedFromMerchant: tx.enrichedFromMerchant ?? null,
    possibleDuplicateIds: [...(tx.possibleDuplicateIds ?? [])],
    reviewReason: tx.reviewReason ?? null,
  };
}

const EMPTY_DRAFT_REFS: { accountId: string | null; categoryId: string | null } = {
  accountId: null,
  categoryId: null,
};

function toTransaction(
  record: ReconciledTransaction,
  existing: Transaction | undefined,
  importBatchId: string | null,
  /** 仅在「新建」或「实际被合并更新」时传入；未变动的既有记录传 null 以保留原 updatedAt */
  nowIso: string | null,
  draftRefs: { accountId: string | null; categoryId: string | null },
): Transaction {
  const createdAt = existing?.createdAt ?? nowIso ?? new Date().toISOString();
  return {
    id: record.id,
    sourceHash: record.sourceHash,
    sourceType: record.sourceType,
    sourceRef: record.sourceRef,
    occurredAt: record.occurredAt,
    amountCents: record.amountCents,
    currency: record.currency,
    direction: record.direction,
    txType: record.txType,
    status: record.status,
    // 既有绑定优先保留；既有为 null 时才用本批草稿提供的 accountId / categoryId 补上
    accountId: existing?.accountId ?? draftRefs.accountId,
    categoryId: existing?.categoryId ?? draftRefs.categoryId,
    merchant: record.merchant,
    note: record.note,
    rawPayload: record.rawPayload,
    importBatchId: existing?.importBatchId ?? importBatchId,
    createdAt,
    updatedAt: nowIso ?? existing?.updatedAt ?? createdAt,
    accountHint: record.accountHint,
    categoryHint: record.categoryHint,
    mergedSources: record.mergedSources.map((source) => ({ ...source })),
    enrichedFromMerchant: record.enrichedFromMerchant,
    possibleDuplicateIds: [...record.possibleDuplicateIds],
    reviewReason: record.reviewReason,
  };
}

const EMPTY_STATS: ReconcileStats = {
  totalInput: 0,
  inserted: 0,
  skippedDuplicate: 0,
  merged: 0,
  enrichedMerchants: 0,
  flaggedPendingReview: 0,
};

/**
 * 内部筹备受理计划（落库与预览的唯一共用入口）：
 * 候选加载（findBySourceHash + findWindowCandidates）、reconcileIngestDrafts、
 * recordByHash / draftRefsById / seedHashes 与每笔 action 判定全部在此完成，
 * 保证 ingestDraftsWithRepository 与 previewIngestDraftsWithRepository 永不漂移。
 */
interface IngestPlan {
  hashes: string[];
  loaded: Map<string, Transaction>;
  stats: ReconcileStats;
  records: ReconciledTransaction[];
  recordByHash: Map<string, ReconciledTransaction>;
  draftRefsById: Map<string, { accountId: string | null; categoryId: string | null }>;
  actions: IngestAction[];
}

async function prepareIngestPlan(
  repo: LedgerRepository,
  drafts: ReadonlyArray<IngestDraft>,
  windowMinutes: number,
): Promise<IngestPlan> {
  const windowMs = windowMinutes * 60_000;
  const loaded = new Map<string, Transaction>();
  const hashes: string[] = [];

  for (const draft of drafts) {
    const hash = await computeSourceHash(draft);
    hashes.push(hash);

    const direct = await repo.findBySourceHash(hash);
    if (direct) {
      loaded.set(direct.id, direct);
    }

    const occurredMs = Date.parse(draft.occurredAt);
    if (Number.isNaN(occurredMs)) {
      continue;
    }
    const candidates = await repo.findWindowCandidates({
      direction: draft.direction,
      amountCents: draft.amountCents,
      currency: draft.currency,
      fromIso: new Date(occurredMs - SQL_WIDEN_MS - windowMs).toISOString(),
      toIso: new Date(occurredMs + SQL_WIDEN_MS + windowMs).toISOString(),
    });
    for (const candidate of candidates) {
      loaded.set(candidate.id, candidate);
    }
  }

  const seeds = Array.from(loaded.values()).map(toSeed);
  const result = await reconcileIngestDrafts(drafts as IngestDraft[], { windowMinutes }, seeds);

  const recordByHash = new Map<string, ReconciledTransaction>();
  for (const record of result.transactions) {
    recordByHash.set(record.sourceHash, record);
    for (const source of record.mergedSources) {
      if (!recordByHash.has(source.sourceHash)) {
        recordByHash.set(source.sourceHash, record);
      }
    }
  }

  // 每条结果流水对应的草稿绑定（首笔提供 accountId / categoryId 的草稿生效）
  const draftRefsById = new Map<string, { accountId: string | null; categoryId: string | null }>();
  drafts.forEach((draft, index) => {
    const record = recordByHash.get(hashes[index] as string);
    if (!record) {
      return;
    }
    const current = draftRefsById.get(record.id) ?? EMPTY_DRAFT_REFS;
    draftRefsById.set(record.id, {
      accountId: current.accountId ?? draft.accountId ?? null,
      categoryId: current.categoryId ?? draft.categoryId ?? null,
    });
  });

  const seedHashes = new Set<string>();
  for (const seed of seeds) {
    seedHashes.add(seed.sourceHash);
    for (const source of seed.mergedSources) {
      seedHashes.add(source.sourceHash);
    }
  }

  const seenInBatch = new Set<string>();
  const actions: IngestAction[] = [];
  drafts.forEach((_, index) => {
    const hash = hashes[index] as string;
    const record = recordByHash.get(hash);
    let action: IngestAction;
    if (seedHashes.has(hash) || seenInBatch.has(hash)) {
      action = "skipped_duplicate";
    } else if (!record) {
      action = "skipped_duplicate";
    } else if (record.sourceHash !== hash) {
      action = "merged_draft";
    } else if (record.possibleDuplicateIds.length > 0) {
      action = "flagged_pending_review";
    } else {
      action = "inserted";
    }
    seenInBatch.add(hash);
    actions.push(action);
  });

  return {
    hashes,
    loaded,
    stats: result.stats,
    records: result.transactions,
    recordByHash,
    draftRefsById,
    actions,
  };
}

/**
 * 把受理计划物化为最终流水（含本地规则分类 + 可选 LLM 兜底）。
 * 落库与预览共用：唯一差别是 nowIso / importBatchId 与是否启用 LLM。
 */
async function materializePlan(
  repo: LedgerRepository,
  plan: IngestPlan,
  options: {
    importBatchId: string | null;
    nowIso: string | null;
    autoClassify: boolean;
    llmClassifier?: TextLlmClassifier | null;
    llmMinConfidence?: number;
  },
): Promise<Array<{ tx: Transaction; changed: boolean; isNew: boolean }>> {
  const llmMinConfidence = options.llmMinConfidence ?? DEFAULT_LLM_MIN_CONFIDENCE;
  // 整个批次仅查询一次规则 / 历史统计 / 分类，避免 N+1
  let enabledRules: ClassificationRule[] | null = null;
  let historyStats: MerchantCategoryStat[] | null = null;
  let allCategories: Category[] | null = null;

  const loadRules = async (): Promise<ClassificationRule[]> => {
    if (enabledRules === null) {
      enabledRules = repo.listClassificationRules
        ? await repo.listClassificationRules({ enabledOnly: true })
        : [];
    }
    return enabledRules;
  };
  const loadHistoryStats = async (): Promise<MerchantCategoryStat[]> => {
    if (historyStats === null) {
      historyStats = repo.listMerchantCategoryStats
        ? await repo.listMerchantCategoryStats()
        : [];
    }
    return historyStats;
  };
  const loadCategories = async (): Promise<Category[]> => {
    if (allCategories === null) {
      allCategories = repo.listCategories ? await repo.listCategories() : [];
    }
    return allCategories;
  };

  const out: Array<{ tx: Transaction; changed: boolean; isNew: boolean }> = [];
  for (const record of plan.records) {
    const existing = plan.loaded.get(record.id);
    const changed =
      !existing || (existing.mergedSources ?? []).length !== record.mergedSources.length;
    const tx = toTransaction(
      record,
      existing,
      options.importBatchId,
      changed ? options.nowIso : null,
      plan.draftRefsById.get(record.id) ?? EMPTY_DRAFT_REFS,
    );

    // 仅对「新建或合并后仍无分类」且本次会落库的流水做自动分类
    // 优先级：① 固定规则 → ② 历史流水自动学习 → ③ 可选 BYOK LLM
    if (changed && options.autoClassify && tx.categoryId === null) {
      const rules = await loadRules();
      const match = rules.length > 0 ? classifyMerchant(tx.merchant, rules) : null;
      if (match) {
        if (match.targetCategoryId !== null) {
          tx.categoryId = match.targetCategoryId;
        }
        if (match.targetTxType !== null) {
          tx.txType = match.targetTxType;
        }
      } else {
        const stats = await loadHistoryStats();
        if (stats.length > 0) {
          const categories = repo.listCategories ? await loadCategories() : null;
          const allowedCategoryIds =
            categories && categories.length > 0
              ? new Set(categories.map((category) => category.id))
              : undefined;
          const historyMatch = classifyByHistory(
            {
              merchant: tx.merchant,
              txType: tx.txType,
              ...(allowedCategoryIds ? { allowedCategoryIds } : {}),
            },
            stats,
          );
          if (historyMatch) {
            tx.categoryId = historyMatch.categoryId;
          }
        }
        if (tx.categoryId === null && options.llmClassifier && repo.listCategories) {
          const categories = await loadCategories();
          if (categories.length > 0) {
            let suggestion = null;
            try {
              suggestion = await options.llmClassifier.suggest({
                merchant: tx.merchant,
                amountCents: tx.amountCents,
                direction: tx.direction,
                txType: tx.txType,
                note: tx.note,
                categories,
              });
            } catch {
              suggestion = null;
            }
            if (
              suggestion &&
              suggestion.categoryId &&
              suggestion.confidence >= llmMinConfidence &&
              // 核心层白名单防线：自定义 TextLlmClassifier 也绝不写入幻觉 categoryId
              categories.some((category) => category.id === suggestion.categoryId)
            ) {
              tx.categoryId = suggestion.categoryId;
            }
          }
        }
      }
    }

    out.push({ tx, changed, isNew: !existing });
  }

  return out;
}

/**
 * 统一持久化入账编排：仓储只负责读写，去重／商户补强一律复用 reconcileIngestDrafts（单一事实来源）。
 */
export async function ingestDraftsWithRepository(
  repo: LedgerRepository,
  drafts: IngestDraft[],
  options: IngestServiceOptions = {},
): Promise<IngestServiceResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const windowMinutes = options.windowMinutes ?? DEFAULT_WINDOW_MINUTES;
  const importBatchId = options.importBatchId ?? null;

  if (drafts.length === 0) {
    return { stats: { ...EMPTY_STATS }, transactions: [], actions: [] };
  }

  const plan = await prepareIngestPlan(repo, drafts, windowMinutes);
  const materialized = await materializePlan(repo, plan, {
    importBatchId,
    nowIso: now(),
    autoClassify: options.autoClassify !== false,
    llmClassifier: options.llmClassifier ?? null,
    ...(options.llmMinConfidence === undefined
      ? {}
      : { llmMinConfidence: options.llmMinConfidence }),
  });

  const transactions: Transaction[] = [];
  for (const { tx, changed, isNew } of materialized) {
    transactions.push(tx);
    if (isNew) {
      await repo.insertTransaction(tx);
      continue;
    }
    if (changed) {
      await repo.updateTransaction(tx);
    }
  }

  const actions: IngestDraftOutcome[] = drafts.map((_, index) => {
    const hash = plan.hashes[index] as string;
    const record = plan.recordByHash.get(hash);
    return {
      index,
      sourceHash: hash,
      action: plan.actions[index] as IngestAction,
      transactionId: record ? record.id : null,
    };
  });

  return { stats: plan.stats, transactions, actions };
}

export interface PreviewOptions {
  windowMinutes?: number;
  autoClassify?: boolean;
}

/**
 * 只读导入预览：与 ingestDraftsWithRepository 复用同一个 prepareIngestPlan / materializePlan，
 * 但绝不调用任何写操作（insertTransaction / updateTransaction / insertImportBatch）。
 */
export async function previewIngestDraftsWithRepository(
  repo: LedgerRepository,
  drafts: IngestDraft[],
  options: PreviewOptions = {},
): Promise<IngestPreviewResult> {
  if (drafts.length === 0) {
    return { stats: { ...EMPTY_STATS }, items: [] };
  }

  const windowMinutes = options.windowMinutes ?? DEFAULT_WINDOW_MINUTES;
  const plan = await prepareIngestPlan(repo, drafts, windowMinutes);
  const materialized = await materializePlan(repo, plan, {
    importBatchId: null,
    nowIso: null,
    autoClassify: options.autoClassify !== false,
    llmClassifier: null,
  });

  const txById = new Map<string, Transaction>();
  for (const { tx } of materialized) {
    txById.set(tx.id, tx);
  }

  const items: IngestPreviewItem[] = drafts.map((draft, index) => {
    const hash = plan.hashes[index] as string;
    const record = plan.recordByHash.get(hash);
    const isNew = record !== undefined && !plan.loaded.has(record.id);
    const tx = record ? txById.get(record.id) ?? null : null;
    return {
      index,
      sourceHash: hash,
      action: plan.actions[index] as IngestAction,
      matchedTransactionId: record && !isNew ? record.id : null,
      enrichedFromMerchant: record ? record.enrichedFromMerchant : null,
      finalMerchant: record ? record.merchant : draft.merchant,
      suggestedCategoryId: tx ? tx.categoryId : null,
      suggestedTxType: tx ? tx.txType : draft.txType,
      possibleDuplicateIds: record ? [...record.possibleDuplicateIds] : [],
    };
  });

  return { stats: plan.stats, items };
}
