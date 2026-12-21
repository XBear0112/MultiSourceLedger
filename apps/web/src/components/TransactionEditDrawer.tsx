import { useCallback, useEffect, useMemo, useState } from "react";
import {
  formatCents,
  type Account,
  type Category,
  type Transaction,
  type TxDirection,
  type TxStatus,
  type TxType,
} from "@ledger/core";
import { ApiError, type ApiClient, type UpdateTransactionPatch } from "../lib/api";
import { SOURCE_TYPE_LABELS, TX_TYPE_LABELS, formatLocalDateTime, formatTxAmount } from "../lib/format";
import { keypadStringToCents, toLocalDateTimeInputValue } from "../lib/quick-add";
import { buildRememberRuleInput, extractSuggestedCategoryId } from "../lib/transactions-filter";

const TX_TYPE_OPTIONS: ReadonlyArray<TxType> = ["expense", "income", "transfer", "refund"];
const DIRECTION_OPTIONS: ReadonlyArray<{ id: TxDirection; label: string }> = [
  { id: "out", label: "支出（out）" },
  { id: "in", label: "收入（in）" },
];
const STATUS_OPTIONS: ReadonlyArray<{ id: TxStatus; label: string }> = [
  { id: "confirmed", label: "正常入账" },
  { id: "archived", label: "已归档" },
];

export interface TransactionEditDrawerProps {
  transaction: Transaction | null;
  api: ApiClient;
  categories: ReadonlyArray<Category>;
  accounts: ReadonlyArray<Account>;
  onClose: () => void;
  onUpdated: (tx: Transaction) => void;
  /** 永久删除成功后的回调（可选）：关闭抽屉 + Toast + 触发列表/总览重拉 */
  onDeleted?: (id: string) => void;
  /** 可选 Toast 提示（记住规则 / 合并去重等附加操作） */
  showToast?: (text: string) => void;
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

/**
 * 共用单笔详情 / 编辑抽屉（总览与流水明细共用）。
 * 可编辑区只覆盖业务字段，并整合智能推荐、记住规则与疑似重复裁决；
 * 来源、官方单号、原始文本与合并来源一律只读，保证可逆追溯。
 */
export function TransactionEditDrawer({
  transaction,
  api,
  categories,
  accounts,
  onClose,
  onUpdated,
  onDeleted,
  showToast,
}: TransactionEditDrawerProps) {
  const [amountInput, setAmountInput] = useState("");
  const [merchant, setMerchant] = useState("");
  const [txType, setTxType] = useState<TxType>("expense");
  const [direction, setDirection] = useState<TxDirection>("out");
  const [categoryId, setCategoryId] = useState("");
  const [accountId, setAccountId] = useState("");
  const [localDateTime, setLocalDateTime] = useState("");
  const [note, setNote] = useState("");
  const [status, setStatus] = useState<TxStatus>("confirmed");
  const [rawOpen, setRawOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [dupBusy, setDupBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<SuggestionState | null>(null);
  const [duplicates, setDuplicates] = useState<DuplicateState | null>(null);
  const [rememberRule, setRememberRule] = useState(false);
  const [rulePattern, setRulePattern] = useState("");
  const [ruleRetro, setRuleRetro] = useState(true);

  useEffect(() => {
    if (transaction === null) {
      return;
    }
    setAmountInput(formatCents(Math.abs(transaction.amountCents)));
    setMerchant(transaction.merchant);
    setTxType(transaction.txType);
    setDirection(transaction.direction);
    setCategoryId(transaction.categoryId ?? "");
    setAccountId(transaction.accountId ?? "");
    setLocalDateTime(toLocalDateTimeInputValue(new Date(transaction.occurredAt)));
    setNote(transaction.note);
    setStatus(transaction.status === "archived" ? "archived" : "confirmed");
    setRawOpen(false);
    setDeleting(false);
    setDupBusy(false);
    setError(null);
    setSuggestion(null);
    setRememberRule(false);
    setRulePattern(transaction.merchant);
    setRuleRetro(true);
  }, [transaction]);

  const duplicateIds = transaction?.possibleDuplicateIds ?? [];
  const duplicateKey = duplicateIds.join(",");

  useEffect(() => {
    if (transaction === null || duplicateIds.length === 0) {
      setDuplicates(null);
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
  }, [api, transaction?.id, duplicateKey]);

  const categoryNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const category of categories) {
      map.set(category.id, category.name);
    }
    return map;
  }, [categories]);

  const handleSuggest = useCallback(async () => {
    if (transaction === null || submitting) {
      return;
    }
    const parsedCents = keypadStringToCents(amountInput) ?? transaction.amountCents;
    setSuggestion({ loading: true, error: null, result: null, llmConfigured: false });
    try {
      const res = await api.suggestCategory({
        merchant: merchant.trim() || transaction.merchant,
        amountCents: parsedCents,
        direction,
        txType,
        note: note.trim(),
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
  }, [api, transaction, submitting, amountInput, merchant, direction, txType, note]);

  const handleMergeDuplicate = useCallback(
    async (dup: Transaction, preferMerchant: "target" | "source") => {
      if (transaction === null || dupBusy || submitting) {
        return;
      }
      setDupBusy(true);
      setError(null);
      try {
        const res = await api.mergeTransaction(transaction.id, {
          mergeFromId: dup.id,
          preferMerchant,
        });
        showToast?.(preferMerchant === "target" ? "已合并并保留本条商户" : "已合并并采用对方商户");
        onUpdated(res.transaction);
        onClose();
      } catch (mergeError) {
        setError(mergeError instanceof Error ? mergeError.message : "合并失败，请稍后重试");
      } finally {
        setDupBusy(false);
      }
    },
    [api, transaction, dupBusy, submitting, showToast, onUpdated, onClose],
  );

  const handleClearDuplicates = useCallback(async () => {
    if (transaction === null || dupBusy || submitting) {
      return;
    }
    setDupBusy(true);
    setError(null);
    try {
      const res = await api.updateTransaction(transaction.id, {
        status: "confirmed",
        clearDuplicates: true,
      });
      showToast?.("已标记为非重复");
      onUpdated(res.transaction);
      onClose();
    } catch (clearError) {
      setError(clearError instanceof Error ? clearError.message : "操作失败，请稍后重试");
    } finally {
      setDupBusy(false);
    }
  }, [api, transaction, dupBusy, submitting, showToast, onUpdated, onClose]);

  // 未归档账户可选；原绑定账户即使已归档也保留，避免静默丢绑定
  const accountOptions = useMemo(() => {
    return accounts.filter(
      (account) => !account.isArchived || account.id === transaction?.accountId,
    );
  }, [accounts, transaction?.accountId]);

  const handleSubmit = useCallback(async () => {
    if (transaction === null || submitting) {
      return;
    }

    const amountCents = keypadStringToCents(amountInput);
    if (amountCents === null) {
      setError("请输入有效金额：大于 0，最多 8 位整数与 2 位小数");
      return;
    }

    let occurredAt: string;
    const local = localDateTime.trim();
    if (local === "") {
      setError("请选择交易时间");
      return;
    }
    const parsed = new Date(local);
    if (Number.isNaN(parsed.getTime())) {
      setError("时间格式无效，请重新选择交易时间");
      return;
    }
    occurredAt = parsed.toISOString();

    const patch: UpdateTransactionPatch = {
      amountCents,
      merchant: merchant.trim(),
      txType,
      direction,
      categoryId: categoryId === "" ? null : categoryId,
      accountId: accountId === "" ? null : accountId,
      occurredAt,
      note: note.trim(),
      status,
    };

    const builtRule =
      rememberRule && categoryId !== ""
        ? buildRememberRuleInput({
            merchant: rulePattern.trim() || merchant.trim(),
            categoryId,
            txType,
            applyRetroactively: ruleRetro,
          })
        : null;
    if (builtRule && !builtRule.ok) {
      setError(builtRule.error);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await api.updateTransaction(transaction.id, patch);
      if (builtRule && builtRule.ok) {
        const ruleRes = await api.createRule(builtRule.input);
        const updated = ruleRes.backfill?.updated ?? 0;
        showToast?.(
          ruleRetro
            ? `已记住规则「${builtRule.input.name}」，回溯更新 ${updated} 笔`
            : `已记住规则「${builtRule.input.name}」`,
        );
      }
      onUpdated(res.transaction);
      onClose();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "保存失败，请稍后重试");
    } finally {
      setSubmitting(false);
    }
  }, [
    api,
    transaction,
    submitting,
    amountInput,
    localDateTime,
    merchant,
    txType,
    direction,
    categoryId,
    accountId,
    note,
    status,
    rememberRule,
    rulePattern,
    ruleRetro,
    showToast,
    onUpdated,
    onClose,
  ]);

  const handleDelete = useCallback(async () => {
    if (transaction === null || deleting) {
      return;
    }
    const confirmed = window.confirm(
      "确定永久删除这笔流水？删除后无法恢复（如仅需隐藏并防止重导，可将状态改为「已归档」）。",
    );
    if (!confirmed) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      await api.deleteTransaction(transaction.id);
      onDeleted?.(transaction.id);
      onClose();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "删除失败，请稍后重试");
    } finally {
      setDeleting(false);
    }
  }, [api, transaction, deleting, onDeleted, onClose]);

  if (transaction === null) {
    return null;
  }

  const mergedSources = transaction.mergedSources ?? [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 md:items-center md:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="流水详情与编辑"
        className="w-full max-h-[92dvh] overflow-y-auto rounded-t-2xl md:max-w-lg md:rounded-2xl bg-white dark:bg-slate-900 shadow-xl px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] md:p-5 space-y-3"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold">流水详情</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            关闭
          </button>
        </div>

        {/* 可编辑区 */}
        <div className="space-y-2">
          <label className="block text-xs text-slate-500 dark:text-slate-400">
            金额（元）
            <input
              type="text"
              inputMode="decimal"
              value={amountInput}
              onChange={(event) => setAmountInput(event.target.value)}
              className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2 text-base tabular-nums outline-none focus:border-emerald-500"
            />
          </label>

          <label className="block text-xs text-slate-500 dark:text-slate-400">
            商户
            <input
              type="text"
              value={merchant}
              onChange={(event) => setMerchant(event.target.value)}
              className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2 text-sm outline-none focus:border-emerald-500"
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="block text-xs text-slate-500 dark:text-slate-400">
              交易类型
              <select
                value={txType}
                onChange={(event) => setTxType(event.target.value as TxType)}
                className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm outline-none focus:border-emerald-500"
              >
                {TX_TYPE_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {TX_TYPE_LABELS[option]}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-slate-500 dark:text-slate-400">
              收支方向
              <select
                value={direction}
                onChange={(event) => setDirection(event.target.value as TxDirection)}
                className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm outline-none focus:border-emerald-500"
              >
                {DIRECTION_OPTIONS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="block text-xs text-slate-500 dark:text-slate-400">
              消费分类
              <select
                value={categoryId}
                onChange={(event) => setCategoryId(event.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm outline-none focus:border-emerald-500"
              >
                <option value="">未分类</option>
                {categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.icon} {category.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-slate-500 dark:text-slate-400">
              账户
              <select
                value={accountId}
                onChange={(event) => setAccountId(event.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm outline-none focus:border-emerald-500"
              >
                <option value="">未指定</option>
                {accountOptions.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                    {account.isArchived ? "（已归档）" : ""}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={submitting || !(merchant.trim() || transaction.merchant.trim())}
                onClick={() => void handleSuggest()}
                className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                {suggestion?.loading ? "推荐中…" : "智能推荐分类"}
              </button>
              {suggestion?.result && suggestion.result.categoryId !== null && (
                <button
                  type="button"
                  onClick={() => setCategoryId(suggestion.result?.categoryId ?? "")}
                  className="rounded-lg bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-700"
                >
                  填入：{categoryNameById.get(suggestion.result.categoryId) ?? "未知分类"}
                </button>
              )}
            </div>
            {suggestion?.error && (
              <p className="text-xs text-rose-600 dark:text-rose-400">{suggestion.error}</p>
            )}
            {suggestion !== null && !suggestion.loading && suggestion.result !== null && (
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {suggestion.result.categoryId !== null
                  ? `${suggestion.result.sourceLabel}${
                      suggestion.result.confidence !== null
                        ? `（置信度 ${Math.round(suggestion.result.confidence * 100)}%）`
                        : ""
                    }`
                  : suggestion.result.txType !== null
                    ? `${suggestion.result.sourceLabel} → 建议类型：${TX_TYPE_LABELS[suggestion.result.txType]}`
                    : suggestion.llmConfigured
                      ? "未命中规则或历史记录，LLM 也未给出可用建议"
                      : "未命中规则或历史记录，且未配置 BYOK LLM"}
              </p>
            )}
          </div>

          {categoryId !== "" && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 space-y-2">
              <label className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
                <input
                  type="checkbox"
                  checked={rememberRule}
                  onChange={(event) => {
                    setRememberRule(event.target.checked);
                    if (event.target.checked && rulePattern.trim() === "") {
                      setRulePattern(merchant.trim() || transaction.merchant);
                    }
                  }}
                />
                保存时记住为自动分类规则
              </label>
              {rememberRule && (
                <div className="space-y-2 pl-5">
                  <input
                    type="text"
                    value={rulePattern}
                    onChange={(event) => setRulePattern(event.target.value)}
                    placeholder="商户关键词"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-emerald-500"
                  />
                  <label className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <input
                      type="checkbox"
                      checked={ruleRetro}
                      onChange={(event) => setRuleRetro(event.target.checked)}
                    />
                    同时回溯历史未分类流水
                  </label>
                </div>
              )}
            </div>
          )}

          {duplicateIds.length > 0 && (
            <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/60 dark:bg-amber-950/30 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-medium text-amber-800 dark:text-amber-300">
                  疑似重复（{duplicateIds.length} 个候选）
                </div>
                <button
                  type="button"
                  disabled={dupBusy || submitting}
                  onClick={() => void handleClearDuplicates()}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  非重复，清除标记
                </button>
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
                <div key={dup.id} className="space-y-2 rounded-lg bg-white dark:bg-slate-900 p-2.5 text-xs">
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-0.5 min-w-0">
                      <div className="font-medium text-slate-500 dark:text-slate-400">当前流水</div>
                      <div className="truncate">{transaction.merchant || "未填写商户"}</div>
                      <div className="tabular-nums">{formatTxAmount(transaction)}</div>
                      <div>{formatLocalDateTime(transaction.occurredAt)}</div>
                      <div>{SOURCE_TYPE_LABELS[transaction.sourceType]}</div>
                    </div>
                    <div className="space-y-0.5 min-w-0">
                      <div className="font-medium text-amber-700 dark:text-amber-300">疑似重复候选</div>
                      <div className="truncate">{dup.merchant || "未填写商户"}</div>
                      <div className="tabular-nums">{formatTxAmount(dup)}</div>
                      <div>{formatLocalDateTime(dup.occurredAt)}</div>
                      <div>{SOURCE_TYPE_LABELS[dup.sourceType]}</div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      disabled={dupBusy || submitting}
                      onClick={() => void handleMergeDuplicate(dup, "target")}
                      className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      合并保留本条
                    </button>
                    <button
                      type="button"
                      disabled={dupBusy || submitting}
                      onClick={() => void handleMergeDuplicate(dup, "source")}
                      className="rounded-lg border border-emerald-500 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 disabled:opacity-50"
                    >
                      合并并采用对方商户
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <label className="block text-xs text-slate-500 dark:text-slate-400">
            发生时间
            <input
              type="datetime-local"
              value={localDateTime}
              onChange={(event) => setLocalDateTime(event.target.value)}
              className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2 text-sm outline-none focus:border-emerald-500"
            />
          </label>

          <label className="block text-xs text-slate-500 dark:text-slate-400">
            备注
            <input
              type="text"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2 text-sm outline-none focus:border-emerald-500"
            />
          </label>

          <label className="block text-xs text-slate-500 dark:text-slate-400">
            状态
            <select
              value={status}
              onChange={(event) => setStatus(event.target.value as TxStatus)}
              className="mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm outline-none focus:border-emerald-500"
            >
              {STATUS_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* 只读追溯区（可逆性原则） */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 p-3 space-y-1.5 text-xs text-slate-600 dark:text-slate-300">
          <div className="font-medium text-slate-700 dark:text-slate-200">来源追溯（只读）</div>
          <div>来源：{SOURCE_TYPE_LABELS[transaction.sourceType]}</div>
          <div>官方单号：{transaction.sourceRef ?? "—"}</div>
          {transaction.enrichedFromMerchant && (
            <div>商户补强前原值：{transaction.enrichedFromMerchant}</div>
          )}
          {transaction.reviewReason && <div>重复提示：{transaction.reviewReason}</div>}

          {transaction.rawPayload && (
            <div>
              <button
                type="button"
                aria-expanded={rawOpen}
                onClick={() => setRawOpen((previous) => !previous)}
                className="mt-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                {rawOpen ? "收起原始文本" : "查看原始文本"}
              </button>
              {rawOpen && (
                <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-slate-900 p-2 font-mono text-[11px] leading-relaxed text-slate-100 whitespace-pre-wrap break-all">
                  {transaction.rawPayload}
                </pre>
              )}
            </div>
          )}

          {mergedSources.length > 0 && (
            <div className="pt-1">
              <div className="font-medium text-slate-700 dark:text-slate-200">
                已合并来源（{mergedSources.length}）
              </div>
              <ul className="mt-1 space-y-1">
                {mergedSources.map((source) => (
                  <li
                    key={source.sourceHash}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1"
                  >
                    <span>{SOURCE_TYPE_LABELS[source.sourceType]}</span>
                    <span> · {source.merchant || "未填写商户"}</span>
                    <span> · {formatLocalDateTime(source.occurredAt)}</span>
                    <span> · 单号 {source.sourceRef ?? "—"}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
          >
            {error}
          </div>
        )}

        <div className="border-t border-slate-200 dark:border-slate-800 pt-3">
          <button
            type="button"
            disabled={deleting || submitting}
            onClick={() => {
              void handleDelete();
            }}
            className="w-full rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 py-2.5 text-sm font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/40 disabled:opacity-50"
          >
            {deleting ? "删除中…" : "删除流水"}
          </button>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 py-2.5 text-sm font-medium text-slate-600 dark:text-slate-300"
          >
            取消
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => {
              void handleSubmit();
            }}
            className="flex-1 rounded-xl bg-emerald-600 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            {submitting ? "保存中…" : "保存修改"}
          </button>
        </div>
      </div>
    </div>
  );
}
