import { useEffect, useMemo, useState } from "react";
import { formatCents, type Account, type Category, type Transaction } from "@ledger/core";
import type { AnalyticsReport } from "@ledger/core";
import type { ApiClient } from "../lib/api";
import {
  formatDeltaRatio,
  resolveAnalyticsRange,
  type AnalyticsPreset,
} from "../lib/analytics-helpers";
import { ACCOUNT_KIND_LABELS, SOURCE_TYPE_LABELS, formatLocalDateTime, formatTxAmount } from "../lib/format";
import { CategoryDonutChart } from "./charts/CategoryDonutChart";
import { TrendChart } from "./charts/TrendChart";
import { InlineCategorySelect } from "./InlineCategorySelect";

export type NavTab = "overview" | "transactions" | "settings";

export interface DrillDownPayload {
  customFrom: string;
  customTo: string;
  categoryId: string | null;
}

export interface OverviewPageProps {
  api: ApiClient;
  refreshKey: number;
  recentTransactions: ReadonlyArray<Transaction>;
  categories: ReadonlyArray<Category>;
  accounts: ReadonlyArray<Account>;
  uncategorizedCount: number;
  onNavigate: (tab: NavTab) => void;
  onQuickAdd: () => void;
  /** 手动重拉（外部上传新账单后立即同步） */
  onRefresh: () => void;
  /** 点击最近流水 / 大额消费直接打开详情抽屉 */
  onSelectTransaction: (tx: Transaction) => void;
  /** 圆环图分类下钻到流水明细 */
  onDrillDown: (payload: DrillDownPayload) => void;
  /** 点击「未分类流水」卡片下钻到未分类明细 */
  onDrillDownUncategorized: () => void;
  /** 行内一键修改分类 */
  onQuickCategoryChange: (txId: string, categoryId: string | null) => Promise<void>;
}

const PRESETS: ReadonlyArray<{ id: AnalyticsPreset; label: string }> = [
  { id: "this_month", label: "本月" },
  { id: "last_month", label: "上月" },
  { id: "this_year", label: "本年" },
  { id: "custom", label: "自定义" },
];

const CARD = "rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4";

export function OverviewPage({
  api,
  refreshKey,
  recentTransactions,
  categories,
  accounts,
  uncategorizedCount,
  onNavigate,
  onQuickAdd,
  onRefresh,
  onSelectTransaction,
  onDrillDown,
  onDrillDownUncategorized,
  onQuickCategoryChange,
}: OverviewPageProps) {
  const [preset, setPreset] = useState<AnalyticsPreset>("this_month");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [report, setReport] = useState<AnalyticsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [range, setRange] = useState(() => resolveAnalyticsRange("this_month", "", ""));
  const [updatingCategoryId, setUpdatingCategoryId] = useState<string | null>(null);

  useEffect(() => {
    const resolved = resolveAnalyticsRange(preset, customFrom, customTo);
    setRange(resolved);
    setRangeError(resolved.error);

    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const next = await api.getAnalytics({
          from: resolved.from,
          to: resolved.to,
          granularity: resolved.granularity,
          tzOffsetMinutes: resolved.tzOffsetMinutes,
        });
        if (cancelled) {
          return;
        }
        setReport(next);
        setError(null);
      } catch (loadError) {
        if (cancelled) {
          return;
        }
        setError(loadError instanceof Error ? loadError.message : "统计加载失败");
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, preset, customFrom, customTo, refreshKey]);

  const accountNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const account of accounts) {
      map.set(account.id, `${account.name}（${ACCOUNT_KIND_LABELS[account.kind]}）`);
    }
    return map;
  }, [accounts]);

  const recent = useMemo(
    () => recentTransactions.filter((tx) => tx.status !== "archived").slice(0, 5),
    [recentTransactions],
  );

  const summary = report?.summary ?? null;
  const comparison = report?.comparison ?? null;

  const openLargeExpense = async (id: string) => {
    try {
      const res = await api.getTransaction(id);
      onSelectTransaction(res.transaction);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "流水详情加载失败");
    }
  };

  const handleInlineCategory = async (txId: string, categoryId: string | null) => {
    if (updatingCategoryId !== null) {
      return;
    }
    setUpdatingCategoryId(txId);
    try {
      await onQuickCategoryChange(txId, categoryId);
    } finally {
      setUpdatingCategoryId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-xl font-semibold">报表总览</h2>
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">{range.label}</span>
        </div>
        <button
          type="button"
          disabled={loading}
          onClick={onRefresh}
          className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
        >
          {loading ? "刷新中…" : "刷新"}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {PRESETS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setPreset(item.id)}
            className={`rounded-full border px-3 py-1 text-xs transition ${
              preset === item.id
                ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                : "border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
            }`}
          >
            {item.label}
          </button>
        ))}
        {preset === "custom" && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <input
              type="date"
              value={customFrom}
              onChange={(event) => setCustomFrom(event.target.value)}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-2 py-1.5 text-sm"
            />
            <span>至</span>
            <input
              type="date"
              value={customTo}
              onChange={(event) => setCustomTo(event.target.value)}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-2 py-1.5 text-sm"
            />
          </div>
        )}
      </div>

      {rangeError && (
        <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          {rangeError}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className={CARD}>
          <div className="text-xs text-slate-500 dark:text-slate-400">区间支出</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-rose-600 dark:text-rose-400">
            ¥{formatCents(summary?.expenseCents ?? 0)}
          </div>
          <div className="mt-1 text-[11px] text-slate-400 tabular-nums">
            日均 ¥{formatCents(summary?.dailyAvgExpenseCents ?? 0)}/天 · 较上期{" "}
            {formatDeltaRatio(comparison?.expenseDeltaRatio ?? null)}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
            已统计 {summary?.includedCount ?? 0} 笔
          </div>
        </div>

        <div className={CARD}>
          <div className="text-xs text-slate-500 dark:text-slate-400">区间收入</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
            ¥{formatCents(summary?.incomeCents ?? 0)}
          </div>
          <div className="mt-1 text-[11px] text-slate-400 tabular-nums">
            另计退款 ¥{formatCents(summary?.refundCents ?? 0)}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
            较上期 {formatDeltaRatio(comparison?.incomeDeltaRatio ?? null)}
          </div>
        </div>

        <div className={CARD}>
          <div className="text-xs text-slate-500 dark:text-slate-400">区间净结余</div>
          <div
            className={`mt-1 text-2xl font-semibold tabular-nums ${
              (summary?.netCents ?? 0) < 0
                ? "text-rose-600 dark:text-rose-400"
                : "text-sky-600 dark:text-sky-400"
            }`}
          >
            {(summary?.netCents ?? 0) < 0 ? "-" : ""}¥{formatCents(Math.abs(summary?.netCents ?? 0))}
          </div>
          <div className="mt-1 text-[11px] text-slate-400 tabular-nums">
            较上期 {comparison === null ? "—" : `${comparison.netDeltaCents < 0 ? "-" : ""}¥${formatCents(Math.abs(comparison.netDeltaCents))}`}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400">收入 − 支出 + 退款</div>
        </div>

        <button
          type="button"
          onClick={onDrillDownUncategorized}
          className={`text-left rounded-xl border p-4 transition ${
            uncategorizedCount > 0
              ? "border-amber-200 dark:border-amber-900/60 bg-amber-50/60 dark:bg-amber-950/30 hover:bg-amber-100/60 dark:hover:bg-amber-900/30"
              : "border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/30 hover:bg-emerald-100/60 dark:hover:bg-emerald-900/30"
          }`}
        >
          <div
            className={`text-xs ${
              uncategorizedCount > 0
                ? "text-amber-700 dark:text-amber-300"
                : "text-emerald-700 dark:text-emerald-300"
            }`}
          >
            未分类流水
          </div>
          <div
            className={`mt-1 text-2xl font-semibold tabular-nums ${
              uncategorizedCount > 0
                ? "text-amber-700 dark:text-amber-300"
                : "text-emerald-700 dark:text-emerald-300"
            }`}
          >
            {uncategorizedCount} 笔
          </div>
          <div
            className={`mt-1 text-[11px] ${
              uncategorizedCount > 0
                ? "text-amber-600/80 dark:text-amber-400/80"
                : "text-emerald-600/80 dark:text-emerald-400/80"
            }`}
          >
            {uncategorizedCount > 0 ? "点击前往补全分类" : "全部已分类"}
          </div>
        </button>
      </section>

      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className={CARD}>
          <h3 className="mb-3 text-sm font-medium">分类占比</h3>
          {loading && report === null ? (
            <div className="h-56 rounded-lg bg-slate-100 dark:bg-slate-800 animate-pulse" />
          ) : (
            <CategoryDonutChart
              items={report?.categoryBreakdown ?? []}
              totalCents={summary?.expenseCents ?? 0}
              onDrillDown={(categoryId) =>
                onDrillDown({
                  customFrom: range.customFrom,
                  customTo: range.customTo,
                  categoryId,
                })
              }
            />
          )}
        </div>

        <div className={CARD}>
          <h3 className="mb-3 text-sm font-medium">收支趋势</h3>
          {loading && report === null ? (
            <div className="h-56 rounded-lg bg-slate-100 dark:bg-slate-800 animate-pulse" />
          ) : (
            <TrendChart buckets={report?.trend ?? []} granularity={range.granularity} />
          )}
        </div>
      </section>

      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className={CARD}>
          <h3 className="mb-3 text-sm font-medium">高频商户 Top 10</h3>
          {(report?.topMerchants ?? []).length === 0 ? (
            <div className="py-6 text-center text-sm text-slate-500 dark:text-slate-400">暂无数据</div>
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {(report?.topMerchants ?? []).slice(0, 10).map((item, index) => (
                <li key={`${item.merchant}-${index}`} className="flex items-center gap-3 py-2 text-sm">
                  <span className="w-5 shrink-0 text-xs tabular-nums text-slate-400">{index + 1}</span>
                  <span className="min-w-0 flex-1 truncate">{item.merchant}</span>
                  <span className="shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400">
                    {item.count} 笔
                  </span>
                  <span className="shrink-0 font-medium tabular-nums">¥{formatCents(item.amountCents)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className={CARD}>
          <h3 className="mb-3 text-sm font-medium">大额消费 Top 10</h3>
          {(report?.largeExpenses ?? []).length === 0 ? (
            <div className="py-6 text-center text-sm text-slate-500 dark:text-slate-400">暂无数据</div>
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {(report?.largeExpenses ?? []).slice(0, 10).map((item) => (
                <li key={item.id}>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => void openLargeExpense(item.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        void openLargeExpense(item.id);
                      }
                    }}
                    className="flex w-full cursor-pointer items-center gap-3 py-2 text-left text-sm hover:bg-slate-50 dark:hover:bg-slate-800/60"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{item.merchant}</span>
                      <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                        <InlineCategorySelect
                          value={item.categoryId}
                          categories={categories}
                          disabled={updatingCategoryId === item.id}
                          onChange={(nextCategoryId) => void handleInlineCategory(item.id, nextCategoryId)}
                        />
                        <span className="tabular-nums">{formatLocalDateTime(item.occurredAt)}</span>
                      </span>
                    </span>
                    <span className="shrink-0 font-medium tabular-nums text-rose-600 dark:text-rose-400">
                      ¥{formatCents(item.amountCents)}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-4 py-3">
          <h3 className="text-sm font-medium">最近流水</h3>
          <button
            type="button"
            onClick={() => onNavigate("transactions")}
            className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline"
          >
            查看全部流水
          </button>
        </div>

        {recent.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
            <p>还没有流水</p>
            <button
              type="button"
              onClick={onQuickAdd}
              className="mt-3 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-700"
            >
              ＋ 手工记一笔
            </button>
          </div>
        ) : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {recent.map((tx) => (
              <li key={tx.id}>
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectTransaction(tx)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelectTransaction(tx);
                    }
                  }}
                  className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/60"
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">
                      {tx.merchant.trim() === "" ? "（未填写商户）" : tx.merchant}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                      <InlineCategorySelect
                        value={tx.categoryId}
                        categories={categories}
                        disabled={updatingCategoryId === tx.id}
                        onChange={(nextCategoryId) => void handleInlineCategory(tx.id, nextCategoryId)}
                      />
                      <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5">
                        {tx.accountId ? (accountNames.get(tx.accountId) ?? "未知账户") : "未绑定账户"}
                      </span>
                      <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5">
                        {SOURCE_TYPE_LABELS[tx.sourceType]}
                      </span>
                      <span className="tabular-nums">{formatLocalDateTime(tx.occurredAt)}</span>
                    </div>
                  </div>
                  <div
                    className={`shrink-0 text-sm font-semibold tabular-nums ${
                      tx.txType === "transfer"
                        ? "text-slate-600 dark:text-slate-300"
                        : tx.direction === "out"
                          ? "text-rose-600 dark:text-rose-400"
                          : "text-emerald-600 dark:text-emerald-400"
                    }`}
                  >
                    {formatTxAmount(tx)}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
