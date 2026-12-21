import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  Account,
  AccountKind,
  Category,
  ClassificationRule,
  RuleMatchMode,
  TxType,
  WebhookTokenSummary,
} from "@ledger/core";
import type { ApiClient, HistoryPatternItem } from "../lib/api";
import type { NavTab } from "./OverviewPage";
import { ImportWorkbench } from "./ImportWorkbench";
import { ExportBackupPanel } from "./ExportBackupPanel";
import type { ThemePreference } from "../lib/theme";
import { buildRememberRuleInput } from "../lib/transactions-filter";
import {
  ACCOUNT_KIND_LABELS,
  CATEGORY_COLOR_PRESETS,
  CATEGORY_ICON_PRESETS,
  MATCH_MODE_LABELS,
  TX_TYPE_LABELS,
  buildCategoryTree,
  getAvailableParentCategories,
  planSeedAccounts,
  planSeedCategories,
  validateAccountForm,
  validateRuleForm,
  type CategoryTxType,
} from "../lib/settings-helpers";

type SectionId = "categories" | "accounts" | "rules" | "tokens" | "appearance" | "import";

const SECTIONS: ReadonlyArray<{ id: SectionId; label: string }> = [
  { id: "import", label: "账单导入与备份" },
  { id: "categories", label: "消费分类" },
  { id: "accounts", label: "多账户" },
  { id: "rules", label: "分类规则" },
  { id: "tokens", label: "Webhook 令牌" },
  { id: "appearance", label: "外观与账号" },
];

const ACCOUNT_KINDS: ReadonlyArray<AccountKind> = [
  "wechat",
  "alipay",
  "cash",
  "debit_card",
  "credit_card",
  "other",
];

const MATCH_MODES: ReadonlyArray<RuleMatchMode> = ["contains", "exact", "regex"];
const RULE_TX_TYPES: ReadonlyArray<TxType> = ["expense", "income", "transfer", "refund"];

export interface SettingsPageProps {
  api: ApiClient;
  onDataChanged: () => void;
  showToast: (text: string) => void;
  themePref: ThemePreference;
  onThemeChange: (pref: ThemePreference) => void;
  onLogout: () => void;
  /** 导入完成后一键跳转「流水明细」 */
  onNavigate?: (tab: NavTab) => void;
}

interface CategoryFormState {
  id: string | null;
  name: string;
  txType: CategoryTxType;
  parentId: string;
  icon: string;
  color: string;
  sortOrder: string;
}

interface AccountFormState {
  id: string | null;
  name: string;
  kind: AccountKind;
  institution: string;
  last4: string;
}

interface RuleFormState {
  id: string | null;
  name: string;
  matchMode: RuleMatchMode;
  merchantPattern: string;
  targetCategoryId: string;
  targetTxType: TxType | "";
  priority: string;
  enabled: boolean;
  applyRetroactively: boolean;
}

const EMPTY_CATEGORY_FORM: CategoryFormState = {
  id: null,
  name: "",
  txType: "expense",
  parentId: "",
  icon: "🍜",
  color: "#ef4444",
  sortOrder: "100",
};

const EMPTY_ACCOUNT_FORM: AccountFormState = {
  id: null,
  name: "",
  kind: "wechat",
  institution: "",
  last4: "",
};

const EMPTY_RULE_FORM: RuleFormState = {
  id: null,
  name: "",
  matchMode: "contains",
  merchantPattern: "",
  targetCategoryId: "",
  targetTxType: "",
  priority: "100",
  enabled: true,
  applyRetroactively: true,
};

const INPUT_CLASS =
  "w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm";
const BUTTON_PRIMARY =
  "rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50";
const BUTTON_SECONDARY =
  "rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50";
const BUTTON_DANGER =
  "rounded-lg border border-rose-200 dark:border-rose-900/60 px-2.5 py-1 text-xs text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40";

function formatDateTime(value: string | null): string {
  if (!value) {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function SettingsPage({
  api,
  onDataChanged,
  showToast,
  themePref,
  onThemeChange,
  onLogout,
  onNavigate,
}: SettingsPageProps) {
  const [section, setSection] = useState<SectionId>("import");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [categories, setCategories] = useState<Category[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [rules, setRules] = useState<ClassificationRule[]>([]);
  const [historyPatterns, setHistoryPatterns] = useState<HistoryPatternItem[]>([]);
  const [tokens, setTokens] = useState<WebhookTokenSummary[]>([]);
  const [loading, setLoading] = useState(false);

  const [categoryTxType, setCategoryTxType] = useState<CategoryTxType>("expense");
  const [categoryForm, setCategoryForm] = useState<CategoryFormState>(EMPTY_CATEGORY_FORM);
  const [accountForm, setAccountForm] = useState<AccountFormState>(EMPTY_ACCOUNT_FORM);
  const [ruleForm, setRuleForm] = useState<RuleFormState>(EMPTY_RULE_FORM);

  const [tokenLabel, setTokenLabel] = useState("iOS 捷径");
  const [revokePrevious, setRevokePrevious] = useState(true);
  const [plainToken, setPlainToken] = useState<string | null>(null);
  const [copyHint, setCopyHint] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const [categoryList, accountList, ruleList, tokenList, patternList] = await Promise.all([
        api.listCategories(),
        api.listAccounts({ includeArchived: true }),
        api.listRules(),
        api.listTokens(),
        api.listHistoryPatterns(),
      ]);
      setCategories(categoryList);
      setAccounts(accountList);
      setRules(ruleList);
      setTokens(tokenList);
      setHistoryPatterns(patternList);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "设置数据加载失败");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const afterMutation = useCallback(async () => {
    await reload();
    onDataChanged();
  }, [reload, onDataChanged]);

  const run = useCallback(
    async (task: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      try {
        await task();
      } catch (err) {
        setError(err instanceof Error ? err.message : "操作失败");
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  // ------------------------------------------------------------ 分类

  const categoryTree = useMemo(
    () => buildCategoryTree(categories, categoryTxType),
    [categories, categoryTxType],
  );

  const parentOptions = useMemo(
    () => getAvailableParentCategories(categories, categoryForm.txType, categoryForm.id),
    [categories, categoryForm.txType, categoryForm.id],
  );

  const startEditCategory = (category: Category) => {
    setCategoryForm({
      id: category.id,
      name: category.name,
      txType: category.txType,
      parentId: category.parentId ?? "",
      icon: category.icon,
      color: category.color,
      sortOrder: String(category.sortOrder),
    });
  };

  const handleSeedCategories = () =>
    run(async () => {
      const plan = planSeedCategories(categories);
      const total = plan.parentsToCreate.length + plan.childrenToCreate.length;
      if (total === 0) {
        showToast("常用分类已齐全，无需重复初始化");
        return;
      }
      const createdParents = new Map<string, string>();
      // 先预填既有的一级分类：父分类已存在、仅补建缺失子分类时，子分类才能挂上既有父级 ID
      for (const category of categories) {
        if (category.parentId === null) {
          createdParents.set(`${category.txType}|${category.name}`, category.id);
        }
      }
      for (const seed of plan.parentsToCreate) {
        const res = await api.createCategory({
          name: seed.name,
          txType: seed.txType,
          parentId: null,
          icon: seed.icon,
          color: seed.color,
          sortOrder: seed.sortOrder,
        });
        createdParents.set(`${seed.txType}|${seed.name}`, res.category.id);
      }
      let childCreated = 0;
      for (const seed of plan.childrenToCreate) {
        const parentId = createdParents.get(`${seed.txType}|${seed.parentName}`);
        if (!parentId) {
          continue;
        }
        await api.createCategory({
          name: seed.name,
          txType: seed.txType,
          parentId,
          icon: seed.icon,
          color: seed.color,
          sortOrder: seed.sortOrder,
        });
        childCreated += 1;
      }
      showToast(`已新增 ${plan.parentsToCreate.length + childCreated} 个常用分类`);
      await afterMutation();
    });

  const handleSubmitCategory = () =>
    run(async () => {
      const name = categoryForm.name.trim();
      if (name.length < 1 || name.length > 64) {
        setError("分类名称需为 1～64 个字符");
        return;
      }
      const sortOrder = Number(categoryForm.sortOrder.trim() || "0");
      if (!Number.isInteger(sortOrder)) {
        setError("排序值需为整数");
        return;
      }
      const payload = {
        name,
        txType: categoryForm.txType,
        parentId: categoryForm.parentId === "" ? null : categoryForm.parentId,
        icon: categoryForm.icon.trim() || "📦",
        color: categoryForm.color.trim() || "#64748b",
        sortOrder,
      };
      if (categoryForm.id) {
        await api.updateCategory(categoryForm.id, payload);
        showToast(`已更新分类「${name}」`);
      } else {
        await api.createCategory(payload);
        showToast(`已新增分类「${name}」`);
      }
      setCategoryForm(EMPTY_CATEGORY_FORM);
      await afterMutation();
    });

  const handleDeleteCategory = (category: Category) => {
    const confirmed = window.confirm(
      `确定删除分类「${category.name}」？该分类下的流水将变为未分类，且仅依赖该分类的规则将自动停用。`,
    );
    if (!confirmed) {
      return;
    }
    void run(async () => {
      await api.deleteCategory(category.id);
      showToast(`已删除分类「${category.name}」`);
      if (categoryForm.id === category.id) {
        setCategoryForm(EMPTY_CATEGORY_FORM);
      }
      await afterMutation();
    });
  };

  // ------------------------------------------------------------ 账户

  const handleSeedAccounts = () =>
    run(async () => {
      const plan = planSeedAccounts(accounts);
      if (plan.length === 0) {
        showToast("常用账户已齐全，无需重复初始化");
        return;
      }
      for (const seed of plan) {
        await api.createAccount({ name: seed.name, kind: seed.kind });
      }
      showToast(`已新增 ${plan.length} 个常用账户`);
      await afterMutation();
    });

  const startEditAccount = (account: Account) => {
    setAccountForm({
      id: account.id,
      name: account.name,
      kind: account.kind,
      institution: account.institution,
      last4: account.last4,
    });
  };

  const handleSubmitAccount = () =>
    run(async () => {
      const validated = validateAccountForm({
        name: accountForm.name,
        kind: accountForm.kind,
        institution: accountForm.institution,
        last4: accountForm.last4,
      });
      if (!validated.ok) {
        setError(validated.error);
        return;
      }
      if (accountForm.id) {
        await api.updateAccount(accountForm.id, validated.value);
        showToast(`已更新账户「${validated.value.name}」`);
      } else {
        await api.createAccount(validated.value);
        showToast(`已新增账户「${validated.value.name}」`);
      }
      setAccountForm(EMPTY_ACCOUNT_FORM);
      await afterMutation();
    });

  const handleToggleArchive = (account: Account) =>
    run(async () => {
      await api.updateAccount(account.id, { isArchived: !account.isArchived });
      showToast(account.isArchived ? `已恢复账户「${account.name}」` : `已归档账户「${account.name}」`);
      await afterMutation();
    });

  const handleDeleteAccount = (account: Account) => {
    const confirmed = window.confirm(`确定删除账户「${account.name}」？该操作不可撤销。`);
    if (!confirmed) {
      return;
    }
    void run(async () => {
      await api.deleteAccount(account.id);
      showToast(`已删除账户「${account.name}」`);
      if (accountForm.id === account.id) {
        setAccountForm(EMPTY_ACCOUNT_FORM);
      }
      await afterMutation();
    });
  };

  // ------------------------------------------------------------ 规则

  const sortedRules = useMemo(
    () => [...rules].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name, "zh-Hans-CN")),
    [rules],
  );

  const categoryNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const category of categories) {
      map.set(category.id, category.name);
    }
    return map;
  }, [categories]);

  const startEditRule = (rule: ClassificationRule) => {
    setRuleForm({
      id: rule.id,
      name: rule.name,
      matchMode: rule.matchMode,
      merchantPattern: rule.merchantPattern,
      targetCategoryId: rule.targetCategoryId ?? "",
      targetTxType: rule.targetTxType ?? "",
      priority: String(rule.priority),
      enabled: rule.enabled,
      applyRetroactively: false,
    });
  };

  const handleApplyAllRules = () =>
    run(async () => {
      const res = await api.applyRules();
      showToast(`已扫描 ${res.scanned} 笔，自动更新 ${res.updated} 笔`);
      await afterMutation();
    });

  const handleApplyRulesWithHistory = () =>
    run(async () => {
      const res = await api.applyRules({ includeHistory: true });
      const ruleUpdated = res.ruleUpdated ?? 0;
      const historyUpdated = res.historyUpdated ?? 0;
      showToast(`规则命中 ${ruleUpdated} 笔，历史学习命中 ${historyUpdated} 笔`);
      await afterMutation();
    });

  const handlePromotePattern = (pattern: HistoryPatternItem) => {
    const built = buildRememberRuleInput({
      merchant: pattern.merchant,
      categoryId: pattern.categoryId,
      txType: pattern.txType,
      applyRetroactively: true,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    void run(async () => {
      const res = await api.createRule(built.input);
      const updated = res.backfill?.updated ?? 0;
      showToast(`已固化规则「${built.input.name}」，回溯更新 ${updated} 笔`);
      await afterMutation();
    });
  };

  const handleApplySingleRule = (rule: ClassificationRule) =>
    run(async () => {
      const res = await api.applyRules(rule.id);
      showToast(`已扫描 ${res.scanned} 笔，自动更新 ${res.updated} 笔`);
      await afterMutation();
    });

  const handleToggleRule = (rule: ClassificationRule) =>
    run(async () => {
      await api.updateRule(rule.id, { enabled: !rule.enabled });
      showToast(rule.enabled ? `已停用规则「${rule.name}」` : `已启用规则「${rule.name}」`);
      await afterMutation();
    });

  const handleDeleteRule = (rule: ClassificationRule) => {
    const confirmed = window.confirm(`确定删除规则「${rule.name}」？`);
    if (!confirmed) {
      return;
    }
    void run(async () => {
      await api.deleteRule(rule.id);
      showToast(`已删除规则「${rule.name}」`);
      if (ruleForm.id === rule.id) {
        setRuleForm(EMPTY_RULE_FORM);
      }
      await afterMutation();
    });
  };

  const handleSubmitRule = () =>
    run(async () => {
      const validated = validateRuleForm({
        name: ruleForm.name,
        matchMode: ruleForm.matchMode,
        merchantPattern: ruleForm.merchantPattern,
        targetCategoryId: ruleForm.targetCategoryId,
        targetTxType: ruleForm.targetTxType,
        priority: ruleForm.priority,
        enabled: ruleForm.enabled,
      });
      if (!validated.ok) {
        setError(validated.error);
        return;
      }
      if (ruleForm.id) {
        await api.updateRule(ruleForm.id, validated.value);
        showToast(`已更新规则「${validated.value.name}」`);
      } else {
        const res = await api.createRule({
          ...validated.value,
          applyRetroactively: ruleForm.applyRetroactively,
        });
        showToast(
          res.backfill
            ? `已新增规则，回溯更新 ${res.backfill.updated} 笔`
            : `已新增规则「${validated.value.name}」`,
        );
      }
      setRuleForm(EMPTY_RULE_FORM);
      await afterMutation();
    });

  // ------------------------------------------------------------ Token

  const handleRotateToken = () =>
    run(async () => {
      const res = await api.rotateToken({
        label: tokenLabel.trim() || "iOS 捷径",
        revokePrevious,
      });
      setPlainToken(res.token);
      setCopyHint(null);
      showToast("已生成新 Token，请立即复制保存");
      await afterMutation();
    });

  const handleRevokeToken = (token: WebhookTokenSummary) => {
    const confirmed = window.confirm(`确定吊销 Token「${token.label}」？吊销后使用它的客户端将立即失效。`);
    if (!confirmed) {
      return;
    }
    void run(async () => {
      await api.revokeToken(token.id);
      showToast(`已吊销 Token「${token.label}」`);
      await afterMutation();
    });
  };

  const handleCopyToken = async () => {
    if (!plainToken) {
      return;
    }
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      setCopyHint("当前环境不支持自动复制，请手动长按 / 选中上方明文复制");
      return;
    }
    try {
      await navigator.clipboard.writeText(plainToken);
      setCopyHint("已复制到剪贴板");
    } catch {
      setCopyHint("自动复制失败，请手动长按 / 选中上方明文复制");
    }
  };

  return (
    <div className="space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold">导入与设置</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            分类、账户、自动分类规则与 Webhook 令牌管理
          </p>
        </div>
        {loading && <span className="text-xs text-slate-400">加载中…</span>}
      </header>

      <nav className="flex gap-2 overflow-x-auto pb-1">
        {SECTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setSection(item.id)}
            className={`shrink-0 rounded-full px-3 py-1.5 text-xs font-medium transition ${
              section === item.id
                ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                : "bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300"
            }`}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {error && (
        <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      {plainToken && (
        <section className="rounded-xl border-2 border-amber-400 bg-amber-50 dark:bg-amber-950/40 p-4 space-y-3">
          <p className="text-sm font-semibold text-amber-800 dark:text-amber-200">
            新 Token 已生成 —— 明文仅显示这一次，关闭后无法再次查看
          </p>
          <code className="block break-all rounded-lg bg-white dark:bg-slate-900 px-3 py-2 font-mono text-xs text-slate-800 dark:text-slate-100 select-all">
            {plainToken}
          </code>
          {copyHint && <p className="text-xs text-amber-700 dark:text-amber-300">{copyHint}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void handleCopyToken()} className={BUTTON_PRIMARY}>
              复制 Token
            </button>
            <button
              type="button"
              onClick={() => {
                setPlainToken(null);
                setCopyHint(null);
              }}
              className={BUTTON_SECONDARY}
            >
              我已保存，关闭显示
            </button>
          </div>
        </section>
      )}

      {section === "categories" && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            {(["expense", "income"] as const).map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => setCategoryTxType(type)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                  categoryTxType === type
                    ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                    : "border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
                }`}
              >
                {type === "expense" ? "支出" : "收入"}
              </button>
            ))}
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSeedCategories()}
              className={BUTTON_SECONDARY}
            >
              一键初始化常用分类
            </button>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
            {categoryTree.length === 0 && (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                暂无{categoryTxType === "expense" ? "支出" : "收入"}分类，可点击「一键初始化常用分类」。
              </p>
            )}
            {categoryTree.map((node) => (
              <div key={node.parent.id} className="space-y-1">
                <CategoryRow
                  category={node.parent}
                  onEdit={startEditCategory}
                  onDelete={handleDeleteCategory}
                  disabled={busy}
                />
                {node.children.map((child) => (
                  <div key={child.id} className="pl-6">
                    <CategoryRow
                      category={child}
                      onEdit={startEditCategory}
                      onDelete={handleDeleteCategory}
                      disabled={busy}
                    />
                  </div>
                ))}
              </div>
            ))}
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
            <h3 className="text-sm font-semibold">
              {categoryForm.id ? "编辑分类" : "新增分类"}
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <input
                value={categoryForm.name}
                onChange={(e) => setCategoryForm({ ...categoryForm, name: e.target.value })}
                placeholder="分类名称"
                className={INPUT_CLASS}
              />
              <select
                value={categoryForm.txType}
                onChange={(e) =>
                  setCategoryForm({
                    ...categoryForm,
                    txType: e.target.value as CategoryTxType,
                    parentId: "",
                  })
                }
                className={INPUT_CLASS}
              >
                <option value="expense">支出</option>
                <option value="income">收入</option>
              </select>
              <select
                value={categoryForm.parentId}
                onChange={(e) => setCategoryForm({ ...categoryForm, parentId: e.target.value })}
                className={INPUT_CLASS}
              >
                <option value="">（作为一级分类）</option>
                {parentOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
              </select>
              <input
                type="number"
                value={categoryForm.sortOrder}
                onChange={(e) => setCategoryForm({ ...categoryForm, sortOrder: e.target.value })}
                placeholder="排序值（越小越靠前）"
                className={INPUT_CLASS}
              />
              <input
                value={categoryForm.icon}
                onChange={(e) => setCategoryForm({ ...categoryForm, icon: e.target.value })}
                placeholder="图标 Emoji"
                className={INPUT_CLASS}
              />
              <input
                value={categoryForm.color}
                onChange={(e) => setCategoryForm({ ...categoryForm, color: e.target.value })}
                placeholder="色标 hex，如 #ef4444"
                className={INPUT_CLASS}
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {CATEGORY_ICON_PRESETS.map((icon) => (
                <button
                  key={icon}
                  type="button"
                  onClick={() => setCategoryForm({ ...categoryForm, icon })}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1 text-sm"
                >
                  {icon}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {CATEGORY_COLOR_PRESETS.map((color) => (
                <button
                  key={color}
                  type="button"
                  aria-label={`色标 ${color}`}
                  onClick={() => setCategoryForm({ ...categoryForm, color })}
                  className="h-6 w-6 rounded-full border border-slate-300 dark:border-slate-600"
                  style={{ backgroundColor: color }}
                />
              ))}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSubmitCategory()}
                className={BUTTON_PRIMARY}
              >
                {categoryForm.id ? "保存修改" : "新增分类"}
              </button>
              {categoryForm.id && (
                <button
                  type="button"
                  onClick={() => setCategoryForm(EMPTY_CATEGORY_FORM)}
                  className={BUTTON_SECONDARY}
                >
                  取消编辑
                </button>
              )}
            </div>
          </div>
        </section>
      )}

      {section === "accounts" && (
        <section className="space-y-4">
          {accounts.length === 0 && (
            <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-4">
              <p className="mb-2 text-xs text-slate-500 dark:text-slate-400">还没有账户。</p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSeedAccounts()}
                className={BUTTON_SECONDARY}
              >
                初始化常用账户（微信/支付宝/现金）
              </button>
            </div>
          )}

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
            {accounts.map((account) => (
              <div
                key={account.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 dark:border-slate-800 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{account.name}</span>
                    <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[11px] text-slate-600 dark:text-slate-300">
                      {ACCOUNT_KIND_LABELS[account.kind]}
                    </span>
                    {account.isArchived && (
                      <span className="rounded-full bg-amber-100 dark:bg-amber-950/60 px-2 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">
                        已归档
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {account.institution || "—"}
                    {account.last4 ? ` · 尾号 ****${account.last4}` : ""}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => startEditAccount(account)}
                    className={BUTTON_SECONDARY}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleToggleArchive(account)}
                    className={BUTTON_SECONDARY}
                  >
                    {account.isArchived ? "恢复启用" : "归档"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleDeleteAccount(account)}
                    className={BUTTON_DANGER}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
            <h3 className="text-sm font-semibold">{accountForm.id ? "编辑账户" : "新增账户"}</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <input
                value={accountForm.name}
                onChange={(e) => setAccountForm({ ...accountForm, name: e.target.value })}
                placeholder="账户名称"
                className={INPUT_CLASS}
              />
              <select
                value={accountForm.kind}
                onChange={(e) =>
                  setAccountForm({ ...accountForm, kind: e.target.value as AccountKind })
                }
                className={INPUT_CLASS}
              >
                {ACCOUNT_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {ACCOUNT_KIND_LABELS[kind]}
                  </option>
                ))}
              </select>
              <input
                value={accountForm.institution}
                onChange={(e) => setAccountForm({ ...accountForm, institution: e.target.value })}
                placeholder="开户机构（选填）"
                className={INPUT_CLASS}
              />
              <input
                value={accountForm.last4}
                inputMode="numeric"
                maxLength={4}
                onChange={(e) => setAccountForm({ ...accountForm, last4: e.target.value })}
                placeholder="尾号（选填）"
                className={INPUT_CLASS}
              />
            </div>
            <p className="text-xs text-amber-700 dark:text-amber-300">
              尾号仅填后 4 位，切勿输入完整卡号。
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSubmitAccount()}
                className={BUTTON_PRIMARY}
              >
                {accountForm.id ? "保存修改" : "新增账户"}
              </button>
              {accountForm.id && (
                <button
                  type="button"
                  onClick={() => setAccountForm(EMPTY_ACCOUNT_FORM)}
                  className={BUTTON_SECONDARY}
                >
                  取消编辑
                </button>
              )}
            </div>
          </div>
        </section>
      )}

      {section === "rules" && (
        <section className="space-y-4">
          <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
            自动分类顺序：① 固定规则 → ② 历史流水自动学习 → ③ 可选 LLM
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleApplyRulesWithHistory()}
              className={BUTTON_PRIMARY}
            >
              规则 + 历史流水一键补全未分类
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleApplyAllRules()}
              className={BUTTON_SECONDARY}
            >
              仅用固定规则回溯
            </button>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
            {sortedRules.length === 0 && (
              <p className="text-xs text-slate-500 dark:text-slate-400">还没有规则。</p>
            )}
            {sortedRules.map((rule) => (
              <div
                key={rule.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 dark:border-slate-800 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{rule.name}</span>
                    <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[11px] text-slate-600 dark:text-slate-300">
                      {MATCH_MODE_LABELS[rule.matchMode]}
                    </span>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                      优先级 {rule.priority}
                    </span>
                  </div>
                  <p className="truncate text-xs text-slate-500 dark:text-slate-400">
                    {rule.merchantPattern}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    目标：
                    {rule.targetCategoryId
                      ? categoryNameById.get(rule.targetCategoryId) ?? "（分类已删除）"
                      : "—"}
                    {rule.targetTxType ? ` · ${TX_TYPE_LABELS[rule.targetTxType]}` : ""}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleToggleRule(rule)}
                    className={BUTTON_SECONDARY}
                  >
                    {rule.enabled ? "停用" : "启用"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleApplySingleRule(rule)}
                    className={BUTTON_SECONDARY}
                  >
                    回溯套用
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => startEditRule(rule)}
                    className={BUTTON_SECONDARY}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleDeleteRule(rule)}
                    className={BUTTON_DANGER}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
            <h3 className="text-sm font-semibold">{ruleForm.id ? "编辑规则" : "新增规则"}</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <input
                value={ruleForm.name}
                onChange={(e) => setRuleForm({ ...ruleForm, name: e.target.value })}
                placeholder="规则名称"
                className={INPUT_CLASS}
              />
              <select
                value={ruleForm.matchMode}
                onChange={(e) =>
                  setRuleForm({ ...ruleForm, matchMode: e.target.value as RuleMatchMode })
                }
                className={INPUT_CLASS}
              >
                {MATCH_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {MATCH_MODE_LABELS[mode]}
                  </option>
                ))}
              </select>
              <input
                value={ruleForm.merchantPattern}
                onChange={(e) => setRuleForm({ ...ruleForm, merchantPattern: e.target.value })}
                placeholder="商户匹配模式"
                className={INPUT_CLASS}
              />
              <select
                value={ruleForm.targetCategoryId}
                onChange={(e) => setRuleForm({ ...ruleForm, targetCategoryId: e.target.value })}
                className={INPUT_CLASS}
              >
                <option value="">（不指定分类）</option>
                {categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.icon} {category.name}
                  </option>
                ))}
              </select>
              <select
                value={ruleForm.targetTxType}
                onChange={(e) =>
                  setRuleForm({ ...ruleForm, targetTxType: e.target.value as TxType | "" })
                }
                className={INPUT_CLASS}
              >
                <option value="">（不指定交易类型）</option>
                {RULE_TX_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {TX_TYPE_LABELS[type]}
                  </option>
                ))}
              </select>
              <input
                type="number"
                value={ruleForm.priority}
                onChange={(e) => setRuleForm({ ...ruleForm, priority: e.target.value })}
                placeholder="优先级（1～10000）"
                className={INPUT_CLASS}
              />
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                checked={ruleForm.enabled}
                onChange={(e) => setRuleForm({ ...ruleForm, enabled: e.target.checked })}
              />
              启用该规则
            </label>
            {!ruleForm.id && (
              <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={ruleForm.applyRetroactively}
                  onChange={(e) =>
                    setRuleForm({ ...ruleForm, applyRetroactively: e.target.checked })
                  }
                />
                创建后立即回溯历史未分类流水
              </label>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSubmitRule()}
                className={BUTTON_PRIMARY}
              >
                {ruleForm.id ? "保存修改" : "新增规则"}
              </button>
              {ruleForm.id && (
                <button
                  type="button"
                  onClick={() => setRuleForm(EMPTY_RULE_FORM)}
                  className={BUTTON_SECONDARY}
                >
                  取消编辑
                </button>
              )}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">历史流水自动学习</h3>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                根据已分类流水自动推断，可一键转为固定规则
              </span>
            </div>
            {historyPatterns.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                暂无稳定的历史分类模式，手动归类几笔流水后会自动出现在这里。
              </p>
            ) : (
              historyPatterns.map((pattern) => (
                <div
                  key={`${pattern.normalizedCore}-${pattern.txType}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 dark:border-slate-800 px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium">{pattern.merchant}</span>
                      <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[11px] text-slate-600 dark:text-slate-300">
                        {TX_TYPE_LABELS[pattern.txType]}
                      </span>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        {pattern.matchCount}/{pattern.totalCount} 笔 · {Math.round(pattern.consistency * 100)}%
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      自动分类为：{categoryNameById.get(pattern.categoryId) ?? "（分类已删除）"}
                    </p>
                  </div>
                  {pattern.coveredByRuleId !== null ? (
                    <span className="rounded-full bg-emerald-100 dark:bg-emerald-950/60 px-2.5 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                      已有固定规则
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handlePromotePattern(pattern)}
                      className={BUTTON_SECONDARY}
                    >
                      转为固定规则
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      )}

      {section === "tokens" && (
        <section className="space-y-4">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
            <h3 className="text-sm font-semibold">轮换生成新 Token</h3>
            <input
              value={tokenLabel}
              onChange={(e) => setTokenLabel(e.target.value)}
              placeholder="标签名称"
              className={INPUT_CLASS}
            />
            <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                checked={revokePrevious}
                onChange={(e) => setRevokePrevious(e.target.checked)}
              />
              同时吊销全部旧 Token
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRotateToken()}
              className={BUTTON_PRIMARY}
            >
              轮换生成新 Token
            </button>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
            {tokens.length === 0 && (
              <p className="text-xs text-slate-500 dark:text-slate-400">还没有 Token。</p>
            )}
            {tokens.map((token) => (
              <div
                key={token.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 dark:border-slate-800 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{token.label}</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] ${
                        token.isRevoked
                          ? "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                          : "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                      }`}
                    >
                      {token.isRevoked ? "已吊销" : "有效"}
                    </span>
                  </div>
                  <p className="font-mono text-xs text-slate-500 dark:text-slate-400">
                    {token.tokenPrefix}…
                  </p>
                  <p className="text-[11px] text-slate-400">
                    创建 {formatDateTime(token.createdAt)} · 最后使用 {formatDateTime(token.lastUsedAt)}
                  </p>
                </div>
                {!token.isRevoked && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleRevokeToken(token)}
                    className={BUTTON_DANGER}
                  >
                    吊销
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {section === "import" && (
        <section className="space-y-4">
          <ImportWorkbench
            api={api}
            onDataChanged={onDataChanged}
            showToast={showToast}
            {...(onNavigate ? { onNavigate } : {})}
          />

          <ExportBackupPanel api={api} showToast={showToast} />
        </section>
      )}

      {section === "appearance" && (
        <section className="space-y-4">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
            <h3 className="text-sm font-semibold">主题</h3>
            <div className="flex flex-wrap gap-3">
              {(
                [
                  { id: "system", label: "跟随系统" },
                  { id: "light", label: "浅色" },
                  { id: "dark", label: "深色" },
                ] as const
              ).map((option) => (
                <label key={option.id} className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="theme"
                    value={option.id}
                    checked={themePref === option.id}
                    onChange={() => onThemeChange(option.id)}
                  />
                  {option.label}
                </label>
              ))}
            </div>
          </div>


          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <button type="button" onClick={onLogout} className={BUTTON_SECONDARY}>
              退出登录
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

function CategoryRow({
  category,
  onEdit,
  onDelete,
  disabled,
}: {
  category: Category;
  onEdit: (category: Category) => void;
  onDelete: (category: Category) => void;
  disabled: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-100 dark:border-slate-800 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: category.color }}
        />
        <span className="text-base">{category.icon}</span>
        <span className="truncate text-sm font-medium">{category.name}</span>
        <span className="text-[11px] text-slate-400 tabular-nums">{category.sortOrder}</span>
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          disabled={disabled}
          onClick={() => onEdit(category)}
          className={BUTTON_SECONDARY}
        >
          编辑
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => onDelete(category)}
          className={BUTTON_DANGER}
        >
          删除
        </button>
      </div>
    </div>
  );
}
