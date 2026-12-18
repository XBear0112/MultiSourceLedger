import { useCallback, useEffect, useMemo, useState } from "react";
import type { Account, Category } from "@ledger/core";
import type { ApiClient, CreateTransactionInput, CreateTransactionResponse } from "../lib/api";
import {
  classifyQueueError,
  createClientSourceRef,
  type EnqueueOutcome,
} from "../lib/offline-queue";
import {
  applyKeypadKey,
  buildQuickAddPayload,
  groupCategoriesForMode,
  toLocalDateTimeInputValue,
  type KeypadKey,
  type QuickAddMode,
} from "../lib/quick-add";

const MODE_TABS: ReadonlyArray<{ id: QuickAddMode; label: string }> = [
  { id: "expense", label: "支出" },
  { id: "income", label: "收入" },
  { id: "transfer", label: "内部转账" },
];

const KEYPAD_ROWS: ReadonlyArray<ReadonlyArray<KeypadKey>> = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
  [".", "0", "backspace"],
];

const KEY_LABELS: Partial<Record<KeypadKey, string>> = {
  backspace: "⌫",
  clear: "清空",
};

export interface QuickAddDrawerProps {
  open: boolean;
  api: ApiClient;
  categories: ReadonlyArray<Category>;
  accounts: ReadonlyArray<Account>;
  onClose: () => void;
  /** 成功写入后回调；userPickedCategory 用于区分「手动选分类」与「后端自动分类」 */
  onSaved: (result: CreateTransactionResponse, meta: { userPickedCategory: boolean }) => void;
  /** 当前模式无分类时引导去设置页初始化 */
  onNavigateSettings: () => void;
  /** 当前是否在线：离线时直接入队，不发请求 */
  isOnline: boolean;
  /** 离线 / 弱网失败时入队；失败时携带真实原因文案（队满 / 存储不可用等） */
  onEnqueueOffline: (
    payload: CreateTransactionInput & { sourceRef: string },
    reason: string | null,
  ) => EnqueueOutcome;
}

/**
 * M2-C 极速手工记账抽屉：移动端底部抽屉 / 桌面端居中弹窗。
 * 单手路径：输入金额 → 点分类 → 点「记一笔」（≤ 3 步）。
 */
export function QuickAddDrawer({
  open,
  api,
  categories,
  accounts,
  onClose,
  onSaved,
  onNavigateSettings,
  isOnline,
  onEnqueueOffline,
}: QuickAddDrawerProps) {
  const [mode, setMode] = useState<QuickAddMode>("expense");
  const [amountInput, setAmountInput] = useState("0");
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [merchant, setMerchant] = useState("");
  const [note, setNote] = useState("");
  const [localDateTime, setLocalDateTime] = useState(() => toLocalDateTimeInputValue());
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const groups = useMemo(() => groupCategoriesForMode(categories, mode), [categories, mode]);

  const availableCategoryIds = useMemo(() => {
    const ids = new Set<string>();
    for (const group of groups) {
      ids.add(group.parent.id);
      for (const child of group.children) {
        ids.add(child.id);
      }
    }
    return ids;
  }, [groups]);

  const selectableAccounts = useMemo(
    () => accounts.filter((account) => !account.isArchived),
    [accounts],
  );

  // 切换模式后清空不再兼容的已选分类（transfer 模式 groups 为空 → 自动清空）
  useEffect(() => {
    if (categoryId !== null && !availableCategoryIds.has(categoryId)) {
      setCategoryId(null);
    }
  }, [categoryId, availableCategoryIds]);

  useEffect(() => {
    if (open) {
      setLocalDateTime(toLocalDateTimeInputValue());
      setError(null);
    }
  }, [open]);

  const pressKey = useCallback((key: KeypadKey) => {
    setAmountInput((previous) => applyKeypadKey(previous, key));
    setError(null);
  }, []);

  // 桌面端键盘快捷：焦点不在输入框时，0-9 / . / Backspace 直接驱动数字键盘，Escape 关闭
  useEffect(() => {
    if (!open) {
      return;
    }
    const handler = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      const target = event.target as HTMLElement | null;
      const tagName = target?.tagName;
      if (tagName === "INPUT" || tagName === "TEXTAREA" || target?.isContentEditable) {
        return;
      }
      if (event.key === "Backspace") {
        event.preventDefault();
        pressKey("backspace");
        return;
      }
      if (event.key === ".") {
        event.preventDefault();
        pressKey(".");
        return;
      }
      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        pressKey(event.key as KeypadKey);
      }
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
    };
  }, [open, onClose, pressKey]);

  const handleSubmit = useCallback(async () => {
    if (submitting) {
      return;
    }
    const built = buildQuickAddPayload({
      mode,
      amountInput,
      categoryId,
      accountId,
      merchant,
      note,
      localDateTime,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }

    // 发送前生成确定性幂等引用：半路断网后即便服务端已落库，重试也 100% 幂等
    const sourceRef = createClientSourceRef();
    const payloadWithRef = { ...built.payload, sourceRef };
    const clearForm = (): void => {
      setAmountInput("0");
      setNote("");
      setMerchant("");
    };

    // 离线与可重试失败共用同一套「入队成功即清表单关闭，失败则就地报错」处理
    const enqueueOrSetError = (reason: string): void => {
      const outcome = onEnqueueOffline(payloadWithRef, reason);
      if (outcome.ok) {
        clearForm();
        onClose();
      } else {
        setError(outcome.error);
      }
    };

    if (!isOnline) {
      enqueueOrSetError("当前处于离线状态");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const result = await api.createTransaction(payloadWithRef);
      clearForm();
      onSaved(result, { userPickedCategory: categoryId !== null });
      onClose();
    } catch (submitError) {
      const message =
        submitError instanceof Error ? submitError.message : "记账失败，请稍后重试";
      const kind = classifyQueueError(submitError);
      if (kind === "retryable" || kind === "auth_required") {
        // 携带同一个 sourceRef 入队，确保后续重试不重复记账
        enqueueOrSetError(message);
      } else {
        // 4xx 业务/表单错误：不入队，让用户当场修正
        setError(message);
      }
    } finally {
      setSubmitting(false);
    }
  }, [
    api,
    mode,
    amountInput,
    categoryId,
    accountId,
    merchant,
    note,
    localDateTime,
    submitting,
    onSaved,
    onClose,
    isOnline,
    onEnqueueOffline,
  ]);

  if (!open) {
    return null;
  }

  const expandedGroup = groups.find(
    (group) =>
      group.children.length > 0 &&
      (group.parent.id === categoryId || group.children.some((child) => child.id === categoryId)),
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 md:items-center md:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="极速手工记账"
        className="w-full max-h-[92dvh] overflow-y-auto rounded-t-2xl md:max-w-md md:rounded-2xl bg-white dark:bg-slate-900 shadow-xl px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] md:p-5 space-y-3"
        onClick={(event) => event.stopPropagation()}
      >
        {/* 顶部：标题 + 关闭 */}
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold">极速记账</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            关闭
          </button>
        </div>

        {/* 交易类型切换 */}
        <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 dark:bg-slate-800 p-1">
          {MODE_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setMode(tab.id)}
              className={`rounded-lg py-2 text-sm font-medium transition ${
                mode === tab.id
                  ? "bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm"
                  : "text-slate-500 dark:text-slate-400"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* 大号金额显示列（点击清空） */}
        <button
          type="button"
          onClick={() => pressKey("clear")}
          title="点击清空"
          className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-3 py-3 text-left"
        >
          <span className="text-xs text-slate-500 dark:text-slate-400">金额</span>
          <div className="text-3xl font-bold tabular-nums">¥ {amountInput}</div>
        </button>

        {/* 常用分类九宫格 */}
        {mode !== "transfer" && (
          <div className="space-y-2">
            {groups.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-3 text-center">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  当前模式还没有分类，初始化分类后即可一键选择
                </p>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onNavigateSettings();
                  }}
                  className="mt-2 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  前往设置初始化分类
                </button>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-2">
                  {groups.map(({ parent }) => {
                    const selected = categoryId === parent.id;
                    return (
                      <button
                        key={parent.id}
                        type="button"
                        onClick={() => {
                          setCategoryId(parent.id);
                          setError(null);
                        }}
                        className={`flex flex-col items-center justify-center gap-1 rounded-xl border py-2.5 px-1 text-xs transition ${
                          selected
                            ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                            : "border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                        }`}
                      >
                        <span className="flex items-center gap-1">
                          <span
                            aria-hidden="true"
                            className="h-2 w-2 rounded-full"
                            style={{ backgroundColor: parent.color || "#10b981" }}
                          />
                          <span className="text-lg leading-none">{parent.icon}</span>
                        </span>
                        <span className="truncate max-w-full">{parent.name}</span>
                      </button>
                    );
                  })}
                </div>

                {expandedGroup && (
                  <div className="flex flex-wrap gap-1.5">
                    {expandedGroup.children.map((child) => {
                      const selected = categoryId === child.id;
                      return (
                        <button
                          key={child.id}
                          type="button"
                          onClick={() => {
                            setCategoryId(child.id);
                            setError(null);
                          }}
                          className={`rounded-full border px-2.5 py-1 text-xs transition ${
                            selected
                              ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                              : "border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                          }`}
                        >
                          {child.icon} {child.name}
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* 账户标签快选 */}
        <div className="flex gap-1.5 overflow-x-auto pb-1">
          <button
            type="button"
            onClick={() => setAccountId(null)}
            className={`shrink-0 rounded-full border px-3 py-1 text-xs transition ${
              accountId === null
                ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                : "border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
            }`}
          >
            不指定
          </button>
          {selectableAccounts.map((account) => (
            <button
              key={account.id}
              type="button"
              onClick={() => setAccountId(account.id)}
              className={`shrink-0 rounded-full border px-3 py-1 text-xs transition ${
                accountId === account.id
                  ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                  : "border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
              }`}
            >
              {account.name}
            </button>
          ))}
        </div>

        {/* 商户快输入 + 展开时间/备注 */}
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={merchant}
            onChange={(event) => setMerchant(event.target.value)}
            placeholder="商户（选填，用于自动分类）"
            className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2 text-base md:text-sm outline-none focus:border-emerald-500"
          />
          <button
            type="button"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((previous) => !previous)}
            className="shrink-0 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {detailsOpen ? "收起" : "时间/备注"}
          </button>
        </div>

        {detailsOpen && (
          <div className="space-y-2">
            <input
              type="datetime-local"
              value={localDateTime}
              onChange={(event) => setLocalDateTime(event.target.value)}
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2 text-base md:text-sm outline-none focus:border-emerald-500"
            />
            <input
              type="text"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="备注（选填）"
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2 text-base md:text-sm outline-none focus:border-emerald-500"
            />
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

        {/* 大按钮数字键盘 */}
        <div className="grid grid-cols-3 gap-2">
          {KEYPAD_ROWS.flat().map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => pressKey(key)}
              className="h-14 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xl font-semibold tabular-nums active:scale-95 transition"
            >
              {KEY_LABELS[key] ?? key}
            </button>
          ))}
          <button
            type="button"
            onClick={() => pressKey("clear")}
            className="h-14 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-medium text-slate-600 dark:text-slate-300 active:scale-95 transition"
          >
            清空
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => {
              void handleSubmit();
            }}
            className="col-span-2 h-14 rounded-xl bg-emerald-600 text-base font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 active:scale-95 transition"
          >
            {submitting ? "记账中…" : "记一笔"}
          </button>
        </div>
      </div>
    </div>
  );
}
