import { useCallback, useEffect, useMemo, useState } from "react";
import type { Account, Category, Transaction } from "@ledger/core";
import { ApiError, type ApiClient } from "../lib/api";
import { SOURCE_TYPE_LABELS, TX_TYPE_LABELS, formatLocalDateTime, formatTxAmount } from "../lib/format";
import { buildRememberRuleInput, extractSuggestedCategoryId } from "../lib/transactions-filter";
import { TransactionEditDrawer } from "./TransactionEditDrawer";

type InboxMode = "pending" | "uncategorized";

export interface InboxPageProps {
  api: ApiClient;
  categories: ReadonlyArray<Category>;
  accounts: ReadonlyArray<Account>;
  pendingCount: number;
  uncategorizedCount: number;
  /** App 侧 refreshKey：任何写入（含悬浮「＋」快记）后由父层驱动列表重查 */
  refreshKey: number;
  onDataChanged: () => void;
  showToast: (text: string) => void;
  onNavigateTransactions: () => void;
}

interface SuggestionState {
  loading: boolean;
  error: string | null;
  result: ReturnType<typeof extractSuggestedCategoryId> | null;
  llmConfigured: boolean;
}

interface DuplicateState {
  loading: boolean;
  error: string | null;
  candidates: Transaction[];
}

interface InboxCardProps {
  tx: Transaction;
  api: ApiClient;
  categories: ReadonlyArray<Category>;
  onChanged: () => void;
  showToast: (text: string) => void;
  onEdit: (tx: Transaction) => void;
}

function InboxCard({ tx, api, categories, onChanged, showToast, onEdit }: InboxCardProps) {
  const [categoryId, setCategoryId] = useState(tx.categoryId ?? "");
  const [rawOpen, setRawOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<SuggestionState | null>(null);
  const [duplicates, setDuplicates] = useState<DuplicateState | null>(null);
  const [ruleOpen, setRuleOpen] = useState(false);
  const [ruleMerchant, setRuleMerchant] = useState(tx.merchant);
  const [ruleRetro, setRuleRetro] = useState(true);

  // 编辑抽屉回写后 tx 会更新：同步本地选择，避免「确认入账」把新分类覆写回旧值
  useEffect(() => {
    setCategoryId(tx.categoryId ?? "");
    setRuleMerchant(tx.merchant);
  }, [tx.id, tx.categoryId, tx.merchant, tx.updatedAt]);

  const duplicateIds = tx.possibleDuplicateIds ?? [];

  useEffect(() => {
    if (duplicateIds.length === 0) {
      return;
    }
    let cancelled = false;
    setDuplicates({ loading: true, error: null, candidates: [] });
    (async () => {
      const candidates: Transaction[] = [];
      let failure: string | null = null;
      for (const id of duplicateIds) {
        try {
          const res = await api.getTransaction(id);
          // 已归档的候选不再参与裁决
          if (res.transaction.status !== "archived") {
            candidates.push(res.transaction);
          }
        } catch (loadError) {
          if (loadError instanceof ApiError && loadError.status === 404) {
            continue;
          }
          failure = loadError instanceof Error ? loadError.message : "疑似重复候选加载失败";
        }
      }
      if (!cancelled) {
        setDuplicates({ loading: false, error: failure, candidates });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, duplicateIds]);

  const categoryName = useMemo(() => {
    const map = new Map<string, string>();
    for (const category of categories) {
      map.set(category.id, category.name);
    }
    return map;
  }, [categories]);

  const run = useCallback(
    async (action: () => Promise<void>) => {
      if (busy) {
        return;
      }
      setBusy(true);
      setError(null);
      try {
        await action();
      } catch (actionError) {
        setError(actionError instanceof Error ? actionError.message : "操作失败，请稍后重试");
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  const handleSuggest = useCallback(() => {
    void run(async () => {
      setSuggestion({ loading: true, error: null, result: null, llmConfigured: false });
      try {
        const res = await api.suggestCategory({
          merchant: tx.merchant,
          amountCents: tx.amountCents,
          direction: tx.direction,
          txType: tx.txType,
          note: tx.note,
        });
        setSuggestion({
          loading: false,
          error: null,
          result: extractSuggestedCategoryId(res),
          llmConfigured: res.llmConfigured,
        });
      } catch (suggestError) {
        setSuggestion({
          loading: false,
          error: suggestError instanceof Error ? suggestError.message : "智能推荐失败",
          result: null,
          llmConfigured: false,
        });
      }
    });
  }, [api, run, tx]);

  const handleConfirm = useCallback(() => {
    void run(async () => {
      await api.updateTransaction(tx.id, {
        categoryId: categoryId === "" ? null : categoryId,
        status: "confirmed",
      });
      showToast("已确认入账");
      onChanged();
    });
  }, [api, run, tx.id, categoryId, showToast, onChanged]);

  const handleRememberRule = useCallback(() => {
    const built = buildRememberRuleInput({
      merchant: ruleMerchant,
      categoryId,
      txType: tx.txType,
      applyRetroactively: ruleRetro,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    void run(async () => {
      const ruleRes = await api.createRule(built.input);
      await api.updateTransaction(tx.id, {
        categoryId: categoryId === "" ? null : categoryId,
        status: "confirmed",
      });
      const updated = ruleRes.backfill?.updated ?? 0;
      showToast(
        ruleRetro
          ? `已记住规则「${built.input.name}」，回溯更新 ${updated} 笔`
          : `已记住规则「${built.input.name}」`,
      );
      setRuleOpen(false);
      onChanged();
    });
  }, [api, run, tx.id, tx.txType, ruleMerchant, ruleRetro, categoryId, showToast, onChanged]);

  const handleArchive = useCallback(() => {
    if (!window.confirm("确认归档这笔流水？归档后不计入统计。")) {
      return;
    }
    void run(async () => {
      await api.updateTransaction(tx.id, { status: "archived" });
      showToast("已归档");
      onChanged();
    });
  }, [api, run, tx.id, showToast, onChanged]);

  const handleMerge = useCallback(
    (dup: Transaction, preferMerchant: "target" | "source") => {
      void run(async () => {
        await api.mergeTransaction(tx.id, { mergeFromId: dup.id, preferMerchant });
        showToast(preferMerchant === "target" ? "已合并并保留本条商户" : "已合并并采用对方商户");
        onChanged();
      });
    },
    [api, run, tx.id, showToast, onChanged],
  );

  const handleNotDuplicate = useCallback(() => {
    void run(async () => {
      await api.updateTransaction(tx.id, { status: "confirmed", clearDuplicates: true });
      showToast("已标记为非重复并确认入账");
      onChanged();
    });
  }, [api, run, tx.id, showToast, onChanged]);

  const amountClass =
    tx.txType === "transfer"
      ? "text-slate-700 dark:text-slate-200"
      : tx.direction === "out"
        ? "text-rose-600 dark:text-rose-400"
        : "text-emerald-600 dark:text-emerald-400";

  return (
    <article className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold">
            {tx.merchant.trim() === "" ? "未填写商户" : tx.merchant}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
            <span>{formatLocalDateTime(tx.occurredAt)}</span>
            <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5">
              {SOURCE_TYPE_LABELS[tx.sourceType]}
            </span>
            <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5">
              {TX_TYPE_LABELS[tx.txType]}
            </span>
            {tx.reviewReason && (
              <span className="rounded-full bg-amber-100 dark:bg-amber-950/60 px-2 py-0.5 text-amber-700 dark:text-amber-300">
                {tx.reviewReason}
              </span>
            )}
          </div>
        </div>
        <div className={`shrink-0 text-base font-semibold tabular-nums ${amountClass}`}>
          {formatTxAmount(tx)}
        </div>
      </div>

      {tx.rawPayload && (
        <div>
          <button
            type="button"
            aria-expanded={rawOpen}
            onClick={() => setRawOpen((previous) => !previous)}
            className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {rawOpen ? "收起原始文本" : "查看原始文本"}
          </button>
          {rawOpen && (
            <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-slate-900 p-2 font-mono text-[11px] leading-relaxed text-slate-100 whitespace-pre-wrap break-all">
              {tx.rawPayload}
            </pre>
          )}
        </div>
      )}

      {/* 智能分类推荐 */}
      <div className="space-y-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={handleSuggest}
          className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
        >
          {suggestion?.loading ? "推荐中…" : "智能推荐"}
        </button>
        {suggestion?.error && (
          <p className="text-xs text-rose-600 dark:text-rose-400">{suggestion.error}</p>
        )}
        {suggestion !== null && !suggestion.loading && suggestion.result !== null && (
          <div className="text-xs text-slate-600 dark:text-slate-300">
            {suggestion.result.categoryId !== null ? (
              <div className="flex flex-wrap items-center gap-2">
                <span>
                  {suggestion.result.sourceLabel} →{" "}
                  {categoryName.get(suggestion.result.categoryId) ?? "未知分类"}
                  {suggestion.result.confidence !== null
                    ? `（置信度 ${Math.round(suggestion.result.confidence * 100)}%）`
                    : ""}
                </span>
                <button
                  type="button"
                  onClick={() => setCategoryId(suggestion.result?.categoryId ?? "")}
                  className="rounded-lg bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
                >
                  填入分类
                </button>
              </div>
            ) : suggestion.result.txType !== null ? (
              <span>
                {suggestion.result.sourceLabel} → 建议交易类型：
                {TX_TYPE_LABELS[suggestion.result.txType]}
              </span>
            ) : suggestion.llmConfigured ? (
              <span>未命中本地规则，LLM 也未给出可用建议</span>
            ) : (
              <span>未命中本地规则，且未配置 BYOK LLM</span>
            )}
          </div>
        )}
      </div>

      {/* 疑似重复比对新卡 */}
      {duplicateIds.length > 0 && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/60 dark:bg-amber-950/30 p-3 space-y-2">
          <div className="text-xs font-medium text-amber-800 dark:text-amber-300">
            疑似重复（{duplicateIds.length} 个候选）
          </div>
          {duplicates?.loading && (
            <p className="text-xs text-slate-500 dark:text-slate-400">正在加载候选流水…</p>
          )}
          {duplicates?.error && (
            <p className="text-xs text-rose-600 dark:text-rose-400">{duplicates.error}</p>
          )}
          {duplicates !== null &&
            !duplicates.loading &&
            duplicates.candidates.length === 0 &&
            !duplicates.error && (
              <p className="text-xs text-slate-500 dark:text-slate-400">候选流水均已归档或不存在</p>
            )}
          {duplicates?.candidates.map((dup) => (
            <div key={dup.id} className="space-y-2 rounded-lg bg-white dark:bg-slate-900 p-2.5">
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="space-y-0.5">
                  <div className="font-medium text-slate-500 dark:text-slate-400">当前流水</div>
                  <div className="truncate">{tx.merchant || "未填写商户"}</div>
                  <div className="tabular-nums">{formatTxAmount(tx)}</div>
                  <div>{formatLocalDateTime(tx.occurredAt)}</div>
                  <div>{SOURCE_TYPE_LABELS[tx.sourceType]}</div>
                  <div>单号 {tx.sourceRef ?? "—"}</div>
                </div>
                <div className="space-y-0.5">
                  <div className="font-medium text-amber-700 dark:text-amber-300">疑似重复候选</div>
                  <div className="truncate">{dup.merchant || "未填写商户"}</div>
                  <div className="tabular-nums">{formatTxAmount(dup)}</div>
                  <div>{formatLocalDateTime(dup.occurredAt)}</div>
                  <div>{SOURCE_TYPE_LABELS[dup.sourceType]}</div>
                  <div>单号 {dup.sourceRef ?? "—"}</div>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleMerge(dup, "target")}
                  className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  合并保留本条
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleMerge(dup, "source")}
                  className="rounded-lg border border-emerald-500 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 disabled:opacity-50"
                >
                  合并并采用对方商户
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleNotDuplicate}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  非重复，保留独立
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 快速裁决动作列 */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={categoryId}
          onChange={(event) => setCategoryId(event.target.value)}
          className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm outline-none focus:border-emerald-500"
        >
          <option value="">未分类</option>
          {categories.map((category) => (
            <option key={category.id} value={category.id}>
              {category.icon} {category.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={busy}
          onClick={handleConfirm}
          className="rounded-xl bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
        >
          确认入账
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setRuleOpen((previous) => !previous)}
          className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
        >
          改类并记住规则
        </button>
        <button
          type="button"
          onClick={() => onEdit(tx)}
          className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          详细编辑
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={handleArchive}
          className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
        >
          归档
        </button>
      </div>

      {ruleOpen && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-2">
          <div className="text-xs font-medium text-slate-600 dark:text-slate-300">
            记住规则（下次同商户自动归类）
          </div>
          <input
            type="text"
            value={ruleMerchant}
            onChange={(event) => setRuleMerchant(event.target.value)}
            placeholder="商户关键词"
            className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2 text-sm outline-none focus:border-emerald-500"
          />
          <div className="text-xs text-slate-500 dark:text-slate-400">
            目标分类：{categoryId === "" ? "未分类" : (categoryName.get(categoryId) ?? "未知分类")}
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
            <input
              type="checkbox"
              checked={ruleRetro}
              onChange={(event) => setRuleRetro(event.target.checked)}
            />
            回溯套用历史未分类流水
          </label>
          <button
            type="button"
            disabled={busy}
            onClick={handleRememberRule}
            className="rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            保存规则并确认入账
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
        >
          {error}
        </div>
      )}
    </article>
  );
}

/** M2-D 待确认收件匣：原始文本核对 + 智能推荐 + 疑似重复裁决 + 一键改类记住规则 */
export function InboxPage({
  api,
  categories,
  accounts,
  pendingCount,
  uncategorizedCount,
  refreshKey,
  onDataChanged,
  showToast,
  onNavigateTransactions,
}: InboxPageProps) {
  const [mode, setMode] = useState<InboxMode>(() => (pendingCount > 0 ? "pending" : "uncategorized"));
  const [userPickedMode, setUserPickedMode] = useState(false);
  const [items, setItems] = useState<Transaction[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Transaction | null>(null);

  // 首次拿到计数后，若用户尚未手动切换，则默认打开「待确认」
  useEffect(() => {
    if (!userPickedMode && pendingCount > 0) {
      setMode("pending");
    }
  }, [pendingCount, userPickedMode]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const res =
          mode === "pending"
            ? await api.listTransactions({ status: "pending_review", limit: 50 })
            : await api.listTransactions({ uncategorizedOnly: true, limit: 50 });
        if (cancelled) {
          return;
        }
        setItems(res.items);
        setError(null);
      } catch (loadError) {
        if (cancelled) {
          return;
        }
        setError(loadError instanceof Error ? loadError.message : "收件匣加载失败");
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, mode, refreshKey]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-semibold">待确认收件匣</h2>
      </div>

      <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-800 p-1">
        <button
          type="button"
          onClick={() => {
            setUserPickedMode(true);
            setMode("pending");
          }}
          className={`rounded-lg px-3 py-1.5 text-sm font-medium transition tabular-nums ${
            mode === "pending"
              ? "bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm"
              : "text-slate-500 dark:text-slate-400"
          }`}
        >
          待确认（{pendingCount}）
        </button>
        <button
          type="button"
          onClick={() => {
            setUserPickedMode(true);
            setMode("uncategorized");
          }}
          className={`rounded-lg px-3 py-1.5 text-sm font-medium transition tabular-nums ${
            mode === "uncategorized"
              ? "bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm"
              : "text-slate-500 dark:text-slate-400"
          }`}
        >
          未分类（{uncategorizedCount}）
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
        >
          {error}
        </div>
      )}

      {loading ? (
        <div className="space-y-3">
          {[0, 1].map((card) => (
            <div
              key={card}
              className="h-32 rounded-xl bg-slate-200 dark:bg-slate-800 animate-pulse"
            />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center space-y-2">
          <p className="text-sm font-medium text-slate-700 dark:text-slate-200">收件匣已清空</p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            没有需要裁决的流水，可以去流水明细查看全部流水。
          </p>
          <button
            type="button"
            onClick={onNavigateTransactions}
            className="rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
          >
            前往流水明细
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((tx) => (
            <InboxCard
              key={tx.id}
              tx={tx}
              api={api}
              categories={categories}
              onChanged={onDataChanged}
              showToast={showToast}
              onEdit={setEditing}
            />
          ))}
        </div>
      )}

      <TransactionEditDrawer
        transaction={editing}
        api={api}
        categories={categories}
        accounts={accounts}
        onClose={() => setEditing(null)}
        onUpdated={() => {
          setEditing(null);
          showToast("已保存修改");
          onDataChanged();
        }}
        onDeleted={() => {
          setEditing(null);
          showToast("已删除流水");
          onDataChanged();
        }}
      />
    </div>
  );
}
