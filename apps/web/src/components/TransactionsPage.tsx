import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Account, Category, SourceType, Transaction, TxStatus, TxType } from "@ledger/core";
import type { ApiClient } from "../lib/api";
import { SOURCE_TYPE_LABELS, TX_TYPE_LABELS, formatLocalDateTime, formatTxAmount } from "../lib/format";
import {
  DEFAULT_TRANSACTIONS_FILTER,
  UNCATEGORIZED_TOKEN,
  toTransactionQueryFilter,
  toggleSelectAllPage,
  toggleSelection,
  type DatePreset,
  type TransactionsFilterState,
} from "../lib/transactions-filter";
import { TransactionEditDrawer } from "./TransactionEditDrawer";
import { InlineCategorySelect } from "./InlineCategorySelect";

const PAGE_LIMIT = 50;

const DATE_PRESETS: ReadonlyArray<{ id: DatePreset; label: string }> = [
  { id: "all", label: "全部" },
  { id: "this_month", label: "本月" },
  { id: "last_30d", label: "近30天" },
  { id: "custom", label: "自定义" },
];

const STATUS_OPTIONS: ReadonlyArray<{ id: TxStatus | ""; label: string }> = [
  { id: "", label: "全部" },
  { id: "confirmed", label: "正常入账" },
  { id: "archived", label: "已归档" },
];

const SOURCE_OPTIONS = Object.keys(SOURCE_TYPE_LABELS) as SourceType[];
const TX_TYPE_OPTIONS = Object.keys(TX_TYPE_LABELS) as TxType[];

export interface TransactionsPageProps {
  api: ApiClient;
  categories: ReadonlyArray<Category>;
  accounts: ReadonlyArray<Account>;
  /** App 侧 refreshKey：任何写入（含悬浮「＋」快记）后由父层驱动列表重查 */
  refreshKey: number;
  onDataChanged: () => void;
  showToast: (text: string) => void;
  /** 行内一键修改分类 */
  onQuickCategoryChange: (txId: string, categoryId: string | null) => Promise<void>;
  /** 一次性下钻筛选：token 递增即覆写当前筛选并回到第一页 */
  drillDownFilter?: { token: number; filter: Partial<TransactionsFilterState> } | null;
}

/** 流水明细：多维筛选 + 行内改类 + 分页 + 批量整理 */
export function TransactionsPage({
  api,
  categories,
  accounts,
  refreshKey,
  drillDownFilter,
  onDataChanged,
  showToast,
  onQuickCategoryChange,
}: TransactionsPageProps) {
  // 首次挂载即套用下钻筛选：避免「默认筛选请求一次 + effect 再请求一次」的双重拉取
  const [filter, setFilter] = useState<TransactionsFilterState>(() =>
    drillDownFilter
      ? { ...DEFAULT_TRANSACTIONS_FILTER, ...drillDownFilter.filter }
      : DEFAULT_TRANSACTIONS_FILTER,
  );
  const appliedTokenRef = useRef<number | null>(drillDownFilter?.token ?? null);
  const [keywordDraft, setKeywordDraft] = useState("");
  const [page, setPage] = useState(0);
  const [items, setItems] = useState<Transaction[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(() =>
    typeof window === "undefined" ? true : window.matchMedia("(min-width: 768px)").matches,
  );
  const [batchMode, setBatchMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set<string>());
  const [batchCategoryId, setBatchCategoryId] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [editing, setEditing] = useState<Transaction | null>(null);
  const [updatingCategoryId, setUpdatingCategoryId] = useState<string | null>(null);

  const handleInlineCategory = useCallback(
    async (txId: string, categoryId: string | null) => {
      if (updatingCategoryId !== null) {
        return;
      }
      setUpdatingCategoryId(txId);
      try {
        await onQuickCategoryChange(txId, categoryId);
      } finally {
        setUpdatingCategoryId(null);
      }
    },
    [onQuickCategoryChange, updatingCategoryId],
  );

  useEffect(() => {
    const token = drillDownFilter?.token ?? null;
    // 挂载时已由初始状态套用；仅在 token 真正变化（已挂载期间的新下钻）时覆写
    if (token === null || token === appliedTokenRef.current || !drillDownFilter) {
      return;
    }
    appliedTokenRef.current = token;
    setFilter({ ...DEFAULT_TRANSACTIONS_FILTER, ...drillDownFilter.filter });
    setKeywordDraft("");
    setPage(0);
  }, [drillDownFilter]);

  const updateFilter = useCallback((patch: Partial<TransactionsFilterState>) => {
    setFilter((previous) => ({ ...previous, ...patch }));
    setPage(0);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const res = await api.listTransactions(
          toTransactionQueryFilter(filter, { limit: PAGE_LIMIT, offset: page * PAGE_LIMIT }),
        );
        if (cancelled) {
          return;
        }
        setItems(res.items);
        setTotal(res.total);
        setError(null);
      } catch (loadError) {
        if (cancelled) {
          return;
        }
        setError(loadError instanceof Error ? loadError.message : "流水加载失败");
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, filter, page, refreshKey]);

  const categoryNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const category of categories) {
      map.set(category.id, `${category.icon} ${category.name}`.trim());
    }
    return map;
  }, [categories]);

  const accountNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const account of accounts) {
      map.set(account.id, account.name);
    }
    return map;
  }, [accounts]);

  const pageIds = useMemo(() => items.map((tx) => tx.id), [items]);
  const totalPages = Math.max(1, Math.ceil(total / PAGE_LIMIT));

  const runBatch = useCallback(
    async (label: string, build: () => Promise<{ updatedCount: number }>) => {
      if (batchBusy || selected.size === 0) {
        return;
      }
      setBatchBusy(true);
      setError(null);
      try {
        const res = await build();
        showToast(`${label}：已更新 ${res.updatedCount} 笔`);
        setSelected(new Set<string>());
        onDataChanged();
      } catch (batchError) {
        setError(batchError instanceof Error ? batchError.message : "批量操作失败");
      } finally {
        setBatchBusy(false);
      }
    },
    [api, batchBusy, selected, showToast, onDataChanged],
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-semibold">流水明细</h2>
        <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">共 {total} 笔</span>
      </div>

      {/* 多维筛选列 */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 space-y-3">
        <div className="flex gap-2">
          <input
            type="search"
            value={keywordDraft}
            onChange={(event) => setKeywordDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                updateFilter({ keyword: keywordDraft });
              }
            }}
            placeholder="搜索商户或备注"
            className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2 text-sm outline-none focus:border-emerald-500"
          />
          <button
            type="button"
            onClick={() => updateFilter({ keyword: keywordDraft })}
            className="rounded-xl bg-slate-900 px-3 py-2 text-sm font-medium text-white dark:bg-slate-100 dark:text-slate-900"
          >
            搜索
          </button>
          <button
            type="button"
            onClick={() => {
              setKeywordDraft("");
              setFilter(DEFAULT_TRANSACTIONS_FILTER);
              setPage(0);
            }}
            className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm text-slate-600 dark:text-slate-300"
          >
            清除
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {DATE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => updateFilter({ datePreset: preset.id })}
              className={`rounded-full border px-3 py-1 text-xs transition ${
                filter.datePreset === preset.id
                  ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                  : "border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
              }`}
            >
              {preset.label}
            </button>
          ))}
          <button
            type="button"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((previous) => !previous)}
            className="ml-auto rounded-full border border-slate-200 dark:border-slate-700 px-3 py-1 text-xs text-slate-600 dark:text-slate-300"
          >
            {advancedOpen ? "收起高级筛选" : "高级筛选"}
          </button>
        </div>

        {filter.datePreset === "custom" && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <input
              type="date"
              value={filter.customFrom}
              onChange={(event) => updateFilter({ customFrom: event.target.value })}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-2 py-1.5 text-sm"
            />
            <span>至</span>
            <input
              type="date"
              value={filter.customTo}
              onChange={(event) => updateFilter({ customTo: event.target.value })}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-2 py-1.5 text-sm"
            />
          </div>
        )}

        {(filter.includeSubcategories === true ||
          (filter.excludeArchived === true && filter.status === "")) && (
          <div className="flex flex-wrap items-center gap-2">
            {filter.includeSubcategories === true && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 px-2.5 py-1 text-xs text-emerald-700 dark:text-emerald-300">
                含二级子分类
                <button
                  type="button"
                  aria-label="关闭含二级子分类"
                  onClick={() => updateFilter({ includeSubcategories: false })}
                  className="ml-1 text-emerald-700 dark:text-emerald-300 hover:opacity-70"
                >
                  ×
                </button>
              </span>
            )}
            {filter.excludeArchived === true && filter.status === "" && (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-500 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-1 text-xs text-amber-700 dark:text-amber-300">
                不含已归档
                <button
                  type="button"
                  aria-label="关闭不含已归档"
                  onClick={() => updateFilter({ excludeArchived: false })}
                  className="ml-1 text-amber-700 dark:text-amber-300 hover:opacity-70"
                >
                  ×
                </button>
              </span>
            )}
          </div>
        )}

        {advancedOpen && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            <select
              value={filter.categoryFilter}
              onChange={(event) =>
                updateFilter({ categoryFilter: event.target.value, includeSubcategories: false })
              }
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
            >
              <option value="">全部分类</option>
              <option value={UNCATEGORIZED_TOKEN}>仅未分类</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.icon} {category.name}
                </option>
              ))}
            </select>

            <select
              value={filter.accountId}
              onChange={(event) => updateFilter({ accountId: event.target.value })}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
            >
              <option value="">全部账户</option>
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </select>

            <select
              value={filter.sourceType}
              onChange={(event) => updateFilter({ sourceType: event.target.value as SourceType | "" })}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
            >
              <option value="">全部来源</option>
              {SOURCE_OPTIONS.map((source) => (
                <option key={source} value={source}>
                  {SOURCE_TYPE_LABELS[source]}
                </option>
              ))}
            </select>

            <select
              value={filter.txType}
              onChange={(event) => updateFilter({ txType: event.target.value as TxType | "" })}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
            >
              <option value="">全部类型</option>
              {TX_TYPE_OPTIONS.map((type) => (
                <option key={type} value={type}>
                  {TX_TYPE_LABELS[type]}
                </option>
              ))}
            </select>

            <select
              value={filter.status}
              onChange={(event) =>
                updateFilter({
                  status: event.target.value as TxStatus | "",
                  // 手动选定具体状态时排除口径必须让位，避免 status 与 excludeArchived 冲突
                  ...(event.target.value === "" ? {} : { excludeArchived: false }),
                })
              }
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm"
            >
              {STATUS_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => {
                setKeywordDraft("");
                setFilter(DEFAULT_TRANSACTIONS_FILTER);
                setPage(0);
              }}
              className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm text-slate-600 dark:text-slate-300"
            >
              重置筛选
            </button>
          </div>
        )}
      </div>

      {/* 工具列 */}
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => {
            setBatchMode((previous) => !previous);
            setSelected(new Set<string>());
          }}
          className={`rounded-xl border px-3 py-2 text-sm font-medium ${
            batchMode
              ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
              : "border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200"
          }`}
        >
          {batchMode ? "退出批量整理" : "批量整理"}
        </button>
        {batchMode && (
          <button
            type="button"
            onClick={() => setSelected((previous) => toggleSelectAllPage(previous, pageIds))}
            className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm text-slate-600 dark:text-slate-300"
          >
            全选本页
          </button>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
        >
          {error}
        </div>
      )}

      {/* 流水列表 */}
      {loading ? (
        <div className="space-y-2">
          {[0, 1, 2, 3].map((row) => (
            <div
              key={row}
              className="h-16 rounded-xl bg-slate-200 dark:bg-slate-800 animate-pulse"
            />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center text-sm text-slate-500 dark:text-slate-400">
          没有符合筛选条件的流水
        </div>
      ) : (
        <ul className="space-y-2">
          {items.map((tx) => {
            const isSelected = selected.has(tx.id);
            const amountClass =
              tx.txType === "transfer"
                ? "text-slate-700 dark:text-slate-200"
                : tx.direction === "out"
                  ? "text-rose-600 dark:text-rose-400"
                  : "text-emerald-600 dark:text-emerald-400";
            return (
              <li key={tx.id}>
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    if (batchMode) {
                      setSelected((previous) => toggleSelection(previous, tx.id));
                    } else {
                      setEditing(tx);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      if (batchMode) {
                        setSelected((previous) => toggleSelection(previous, tx.id));
                      } else {
                        setEditing(tx);
                      }
                    }
                  }}
                  className={`w-full cursor-pointer rounded-xl border p-3 text-left transition ${
                    batchMode && isSelected
                      ? "border-emerald-500 bg-emerald-50/60 dark:bg-emerald-950/30"
                      : "border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800/60"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-2">
                      {batchMode && (
                        <input
                          type="checkbox"
                          checked={isSelected}
                          readOnly
                          className="mt-1"
                          aria-label="选择该笔流水"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium">
                          {tx.merchant.trim() === "" ? "未填写商户" : tx.merchant}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                          {batchMode ? (
                            <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5">
                              {tx.categoryId ? (categoryNames.get(tx.categoryId) ?? "未知分类") : "未分类"}
                            </span>
                          ) : (
                            <InlineCategorySelect
                              value={tx.categoryId}
                              categories={categories}
                              disabled={updatingCategoryId === tx.id}
                              onChange={(nextCategoryId) => void handleInlineCategory(tx.id, nextCategoryId)}
                            />
                          )}
                          {tx.accountId && (
                            <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5">
                              {accountNames.get(tx.accountId) ?? "未知账户"}
                            </span>
                          )}
                          <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5">
                            {SOURCE_TYPE_LABELS[tx.sourceType]}
                          </span>
                          {(tx.possibleDuplicateIds?.length ?? 0) > 0 && (
                            <span className="rounded-full bg-amber-100 dark:bg-amber-950/60 px-2 py-0.5 text-amber-700 dark:text-amber-300">
                              疑似重复
                            </span>
                          )}
                          {tx.status === "archived" && (
                            <span className="rounded-full bg-slate-200 dark:bg-slate-700 px-2 py-0.5 text-slate-600 dark:text-slate-300">
                              已归档
                            </span>
                          )}
                        </div>
                        {tx.note.trim() !== "" && (
                          <p className="mt-1 truncate text-xs text-slate-500 dark:text-slate-400">
                            {tx.note}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className={`text-sm font-semibold tabular-nums ${amountClass}`}>
                        {formatTxAmount(tx)}
                      </div>
                      <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        {formatLocalDateTime(tx.occurredAt)}
                      </div>
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {/* 分页 */}
      <div className="flex items-center justify-center gap-3 text-xs text-slate-600 dark:text-slate-300">
        <button
          type="button"
          disabled={page === 0 || loading}
          onClick={() => setPage((previous) => Math.max(0, previous - 1))}
          className="rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 disabled:opacity-40"
        >
          上一页
        </button>
        <span className="tabular-nums">
          第 {page + 1} / {totalPages} 页
        </span>
        <button
          type="button"
          disabled={page + 1 >= totalPages || loading}
          onClick={() => setPage((previous) => previous + 1)}
          className="rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 disabled:opacity-40"
        >
          下一页
        </button>
      </div>

      {/* 批次操作浮动条 */}
      {batchMode && selected.size > 0 && (
        <div className="fixed inset-x-4 bottom-16 z-40 md:inset-x-auto md:left-1/2 md:bottom-6 md:-translate-x-1/2 md:w-[36rem] rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 shadow-xl">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium tabular-nums">已选 {selected.size} 笔</span>
            <select
              value={batchCategoryId}
              onChange={(event) => setBatchCategoryId(event.target.value)}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-sm"
            >
              <option value="">选择分类…</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.icon} {category.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={batchBusy || batchCategoryId === ""}
              onClick={() => {
                void runBatch("批量改分类", () =>
                  api.batchUpdateTransactions({ ids: [...selected], categoryId: batchCategoryId }),
                );
              }}
              className="rounded-xl bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              应用分类
            </button>
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => {
                void runBatch("标为内部转账", () =>
                  api.batchUpdateTransactions({ ids: [...selected], txType: "transfer" }),
                );
              }}
              className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-sm text-slate-700 dark:text-slate-200 disabled:opacity-50"
            >
              标为内部转账
            </button>
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => {
                if (batchBusy || selected.size === 0) {
                  return;
                }
                const count = selected.size;
                const confirmed = window.confirm(
                  `确定永久删除已选的 ${count} 笔流水？删除后无法恢复（如仅需从统计中排除并防止重导，建议改状态为已归档）。`,
                );
                if (!confirmed) {
                  return;
                }
                const ids = [...selected];
                const resetPage = page > 0 && count >= items.length;
                void (async () => {
                  setBatchBusy(true);
                  setError(null);
                  try {
                    const res = await api.batchDeleteTransactions({ ids });
                    showToast(`批量删除：已删除 ${res.deletedCount} 笔`);
                    setSelected(new Set<string>());
                    if (resetPage) {
                      setPage(0);
                    }
                    onDataChanged();
                  } catch (batchError) {
                    setError(batchError instanceof Error ? batchError.message : "批量删除失败");
                  } finally {
                    setBatchBusy(false);
                  }
                })();
              }}
              className="rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3 py-1.5 text-sm font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/40 disabled:opacity-50"
            >
              批量删除
            </button>
          </div>
        </div>
      )}

      <TransactionEditDrawer
        transaction={editing}
        api={api}
        categories={categories}
        accounts={accounts}
        showToast={showToast}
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
