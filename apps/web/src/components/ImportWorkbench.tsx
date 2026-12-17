import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatCents,
  type Account,
  type Category,
  type ClassificationRule,
  type IngestAction,
  type IngestDraft,
  type IngestPreviewItem,
  type ImportBatchRecord,
  type ReconcileStats,
  type SourceType,
} from "@ledger/core";
import type { ApiClient } from "../lib/api";
import type { NavTab } from "./OverviewPage";
import {
  ENCODING_LABELS,
  MAX_IMPORT_CHUNK_SIZE,
  PREVIEW_PAGE_SIZE,
  SOURCE_OVERRIDE_LABELS,
  buildDefaultSelectedIndices,
  chunkDrafts,
  mergeReconcileStats,
  parseStatementBytes,
  reconcileCrossChunkPreview,
  reindexPreviewChunks,
  type ParsedStatement,
  type PreviewChunk,
  type StatementSourceOverride,
} from "../lib/import-workbench";
import {
  planBackupMetadataRestore,
  remapDraftReferences,
  type JsonBackupMetadata,
} from "../lib/json-import";
import { SOURCE_TYPE_LABELS, TX_TYPE_LABELS } from "../lib/format";

export interface ImportWorkbenchProps {
  api: ApiClient;
  onDataChanged: () => void;
  showToast: (text: string) => void;
  onNavigate?: (tab: NavTab) => void;
}

interface FileEntry {
  key: string;
  filename: string;
  sourceType: SourceType;
  drafts: IngestDraft[];
  /** 该文件首笔草稿在全局草稿数组中的偏移 */
  offset: number;
}

type ActionFilter = "all" | IngestAction;

const ACTION_LABELS: Readonly<Record<IngestAction, string>> = {
  inserted: "新增",
  merged_draft: "合并补强",
  flagged_pending_review: "待确认",
  skipped_duplicate: "重复跳过",
};

const ACTION_BADGES: Readonly<Record<IngestAction, string>> = {
  inserted: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300",
  merged_draft: "bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300",
  flagged_pending_review: "bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300",
  skipped_duplicate: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
};

const BUTTON_PRIMARY =
  "rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50";
const BUTTON_SECONDARY =
  "rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50";

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function ImportWorkbench({
  api,
  onDataChanged,
  showToast,
  onNavigate,
}: ImportWorkbenchProps) {
  const [override, setOverride] = useState<StatementSourceOverride>("auto");
  const [parsed, setParsed] = useState<ParsedStatement[]>([]);
  const [parsing, setParsing] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [expandedWarnings, setExpandedWarnings] = useState<Record<string, boolean>>({});

  const [previewItems, setPreviewItems] = useState<IngestPreviewItem[]>([]);
  const [previewStats, setPreviewStats] = useState<ReconcileStats | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewNonce, setPreviewNonce] = useState(0);

  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [actionFilter, setActionFilter] = useState<ActionFilter>("all");
  const [visibleCount, setVisibleCount] = useState(PREVIEW_PAGE_SIZE);

  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<{ current: number; total: number }>({
    current: 0,
    total: 0,
  });
  const [importError, setImportError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<ReconcileStats | null>(null);

  const [batches, setBatches] = useState<ImportBatchRecord[]>([]);
  const [categoryNames, setCategoryNames] = useState<Map<string, string>>(() => new Map());
  const [existingCategories, setExistingCategories] = useState<Category[]>([]);
  const [existingAccounts, setExistingAccounts] = useState<Account[]>([]);
  const [existingRules, setExistingRules] = useState<ClassificationRule[]>([]);
  const [restoreMetadata, setRestoreMetadata] = useState(true);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewTokenRef = useRef(0);

  const loadBatches = useCallback(async () => {
    try {
      setBatches(await api.listImportBatches(20));
    } catch {
      /* 历史批次加载失败不阻断导入主流程 */
    }
  }, [api]);

  useEffect(() => {
    void loadBatches();
  }, [loadBatches]);

  const loadMetadata = useCallback(async () => {
    try {
      const [list, accountList, ruleList] = await Promise.all([
        api.listCategories(),
        api.listAccounts({ includeArchived: true }),
        api.listRules(),
      ]);
      const map = new Map<string, string>();
      for (const category of list) {
        map.set(category.id, category.name);
      }
      setCategoryNames(map);
      setExistingCategories(list);
      setExistingAccounts(accountList);
      setExistingRules(ruleList);
    } catch {
      /* 元数据缺失时仅显示「未分类」，不阻断导入主流程 */
    }
  }, [api]);

  useEffect(() => {
    void loadMetadata();
  }, [loadMetadata]);

  const entries = useMemo<FileEntry[]>(() => {
    const out: FileEntry[] = [];
    let offset = 0;
    parsed.forEach((file, index) => {
      if (file.error !== null || file.detectedSourceType === null || file.drafts.length === 0) {
        return;
      }
      out.push({
        key: String(index) + ":" + file.filename,
        filename: file.filename,
        sourceType: file.detectedSourceType,
        drafts: file.drafts,
        offset,
      });
      offset += file.drafts.length;
    });
    return out;
  }, [parsed]);

  const allDrafts = useMemo(() => entries.flatMap((entry) => entry.drafts), [entries]);

  // 合并所有 JSON 备份文件的元数据（按 ID 去重）
  const backupMetadata = useMemo<JsonBackupMetadata | null>(() => {
    const categories = new Map<string, JsonBackupMetadata["categories"][number]>();
    const accounts = new Map<string, JsonBackupMetadata["accounts"][number]>();
    const rules = new Map<string, JsonBackupMetadata["classificationRules"][number]>();
    for (const file of parsed) {
      const metadata = file.backupMetadata;
      if (metadata === undefined || metadata === null) {
        continue;
      }
      for (const category of metadata.categories) {
        categories.set(category.id, category);
      }
      for (const account of metadata.accounts) {
        accounts.set(account.id, account);
      }
      for (const rule of metadata.classificationRules) {
        rules.set(rule.id, rule);
      }
    }
    if (categories.size === 0 && accounts.size === 0 && rules.size === 0) {
      return null;
    }
    return {
      categories: [...categories.values()],
      accounts: [...accounts.values()],
      classificationRules: [...rules.values()],
    };
  }, [parsed]);

  const restorePlan = useMemo(
    () =>
      backupMetadata === null
        ? null
        : planBackupMetadataRestore(backupMetadata, {
            categories: existingCategories,
            accounts: existingAccounts,
            rules: existingRules,
          }),
    [backupMetadata, existingCategories, existingAccounts, existingRules],
  );

  const pendingMetadataTotal = restorePlan?.toCreateCount ?? 0;

  // 预检前清理悬空外键：备份旧 ID 先映射，未恢复的引用一律移除
  const remappedDrafts = useMemo(
    () =>
      remapDraftReferences(
        allDrafts,
        {
          categoryIdMap: restorePlan?.initialCategoryIdMap ?? new Map<string, string>(),
          accountIdMap: restorePlan?.initialAccountIdMap ?? new Map<string, string>(),
        },
        {
          categoryIds: new Set(existingCategories.map((category) => category.id)),
          accountIds: new Set(existingAccounts.map((account) => account.id)),
        },
      ),
    [allDrafts, restorePlan, existingCategories, existingAccounts],
  );

  const handleFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) {
        return;
      }
      // 重新选择文件时清除上一次的落库结果与错误，避免旧横幅残留在新文件之上
      setImportResult(null);
      setImportError(null);
      setParsing(true);
      const results: ParsedStatement[] = [];
      for (const file of files) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          results.push(await parseStatementBytes(bytes, file.name, override));
        } catch (error) {
          results.push({
            filename: file.name,
            detectedSourceType: null,
            container: "csv",
            encoding: "utf-8",
            drafts: [],
            warnings: [],
            error:
              "读取文件「" +
              file.name +
              "」失败：" +
              (error instanceof Error ? error.message : "未知错误"),
          });
        }
      }
      setParsed((prev) => [...prev, ...results]);
      setParsing(false);
    },
    [override],
  );

  // ------------------------------------------------------------ Step 2 服务端只读预检
  useEffect(() => {
    if (remappedDrafts.length === 0) {
      setPreviewItems([]);
      setPreviewStats(null);
      setSelected(new Set());
      setPreviewError(null);
      return;
    }
    const token = previewTokenRef.current + 1;
    previewTokenRef.current = token;
    setPreviewLoading(true);
    setPreviewError(null);

    (async () => {
      try {
        const chunks = chunkDrafts(remappedDrafts, MAX_IMPORT_CHUNK_SIZE);
        const collected: PreviewChunk[] = [];
        const statsList: ReconcileStats[] = [];
        let offset = 0;
        for (const chunk of chunks) {
          const res = await api.previewIngestBatch(chunk);
          if (previewTokenRef.current !== token) {
            return;
          }
          collected.push({ offset, items: res.items });
          statsList.push(res.stats);
          offset += chunk.length;
        }
        const chunked = reindexPreviewChunks(collected);
        // 多片预览必须跨片重算，否则跨片重复会被误标为「新增」
        const reconciled = await reconcileCrossChunkPreview(remappedDrafts, chunked);
        if (previewTokenRef.current !== token) {
          return;
        }
        const items = reconciled.items;
        setPreviewItems(items);
        setPreviewStats(reconciled.stats);
        setSelected(buildDefaultSelectedIndices(items));
        setVisibleCount(PREVIEW_PAGE_SIZE);
      } catch (error) {
        if (previewTokenRef.current !== token) {
          return;
        }
        setPreviewError(error instanceof Error ? error.message : "预检失败");
      } finally {
        if (previewTokenRef.current === token) {
          setPreviewLoading(false);
        }
      }
    })();

    return () => {
      previewTokenRef.current += 1;
    };
  }, [api, remappedDrafts, previewNonce]);

  const filteredItems = useMemo(
    () =>
      actionFilter === "all"
        ? previewItems
        : previewItems.filter((item) => item.action === actionFilter),
    [previewItems, actionFilter],
  );

  const visibleItems = useMemo(
    () => filteredItems.slice(0, visibleCount),
    [filteredItems, visibleCount],
  );

  const toggleRow = (index: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  };

  const selectFiltered = (on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const item of filteredItems) {
        if (on) {
          next.add(item.index);
        } else {
          next.delete(item.index);
        }
      }
      return next;
    });
  };

  // ------------------------------------------------------------ Step 3 分片确认导入
  const handleImport = useCallback(async () => {
    const needMetadata =
      restoreMetadata && restorePlan !== null && restorePlan.toCreateCount > 0;
    if ((selected.size === 0 && !needMetadata) || importing) {
      return;
    }
    let totalChunks = 0;
    for (const entry of entries) {
      const count = entry.drafts.filter((_, index) => selected.has(entry.offset + index)).length;
      if (count > 0) {
        totalChunks += Math.ceil(count / MAX_IMPORT_CHUNK_SIZE);
      }
    }

    setImporting(true);
    setImportError(null);
    setImportProgress({ current: 0, total: totalChunks });
    const statsList: ReconcileStats[] = [];
    let done = 0;
    let createdCategories = 0;
    let createdAccounts = 0;
    let createdRules = 0;

    try {
      const categoryIdMap = new Map<string, string>(restorePlan?.initialCategoryIdMap ?? []);
      const accountIdMap = new Map<string, string>(restorePlan?.initialAccountIdMap ?? []);
      const validCategoryIds = new Set(existingCategories.map((category) => category.id));
      const validAccountIds = new Set(existingAccounts.map((account) => account.id));

      if (needMetadata && restorePlan !== null) {
        // ① 一级分类
        for (const parent of restorePlan.parentsToCreate) {
          const res = await api.createCategory({
            name: parent.name,
            txType: parent.txType,
            parentId: null,
            icon: parent.icon,
            color: parent.color,
            sortOrder: parent.sortOrder,
          });
          categoryIdMap.set(parent.backupId, res.category.id);
          validCategoryIds.add(res.category.id);
          createdCategories += 1;
        }
        // ② 二级分类（父级索引 = 既有 ∪ 本次新建）
        for (const child of restorePlan.childrenToCreate) {
          const parentId =
            child.parentRef === null
              ? null
              : child.parentRef.kind === "existing"
                ? child.parentRef.id
                : (categoryIdMap.get(child.parentRef.backupId) ?? null);
          if (child.parentRef !== null && parentId === null) {
            continue;
          }
          const res = await api.createCategory({
            name: child.name,
            txType: child.txType,
            parentId,
            icon: child.icon,
            color: child.color,
            sortOrder: child.sortOrder,
          });
          categoryIdMap.set(child.backupId, res.category.id);
          validCategoryIds.add(res.category.id);
          createdCategories += 1;
        }
        // ③ 账户
        for (const account of restorePlan.accountsToCreate) {
          const res = await api.createAccount({
            name: account.name,
            kind: account.kind,
            institution: account.institution,
            last4: account.last4,
          });
          accountIdMap.set(account.id, res.account.id);
          validAccountIds.add(res.account.id);
          createdAccounts += 1;
          if (account.isArchived) {
            await api.updateAccount(res.account.id, { isArchived: true });
          }
        }
        // ④ 分类规则（不回溯套用，避免与本次导入重复改类）
        for (const rule of restorePlan.rulesToCreate) {
          const targetCategoryId =
            rule.backupTargetCategoryId === null
              ? null
              : (categoryIdMap.get(rule.backupTargetCategoryId) ??
                (validCategoryIds.has(rule.backupTargetCategoryId)
                  ? rule.backupTargetCategoryId
                  : null));
          if (targetCategoryId === null && rule.targetTxType === null) {
            continue;
          }
          await api.createRule({
            name: rule.name,
            matchMode: rule.matchMode,
            merchantPattern: rule.merchantPattern,
            targetCategoryId,
            targetTxType: rule.targetTxType,
            priority: rule.priority,
            enabled: rule.enabled,
            applyRetroactively: false,
          });
          createdRules += 1;
        }
        // 元数据刷新必须等全部分片落库完成后再执行：中途刷新会改变
        // remappedDrafts，进而在落库进行中并发重跑 Step 2 预检并覆写 selected
      }

      // 必须以保留原始备份 ID 的 allDrafts 为输入：remappedDrafts 已在预检阶段
      // 把「当前库内不存在」的引用剥离为 undefined，再映射就永远匹配不到新建实体，
      // 会让备份还原后的流水全部丢失分类与账户（LESSONS.md 回归防线）。
      const finalDrafts = remapDraftReferences(
        allDrafts,
        { categoryIdMap, accountIdMap },
        { categoryIds: validCategoryIds, accountIds: validAccountIds },
      );

      for (const entry of entries) {
        const drafts = finalDrafts
          .slice(entry.offset, entry.offset + entry.drafts.length)
          .filter((_, index) => selected.has(entry.offset + index));
        for (const chunk of chunkDrafts(drafts, MAX_IMPORT_CHUNK_SIZE)) {
          done += 1;
          setImportProgress({ current: done, total: totalChunks });
          const res = await api.ingestBatch({
            drafts: chunk,
            sourceType: entry.sourceType,
            filename: entry.filename,
          });
          statsList.push(res.stats);
        }
      }
      const merged = mergeReconcileStats(statsList);
      setImportResult(merged);
      onDataChanged();
      const baseToast =
        "导入完成：新增 " +
        merged.inserted +
        " 笔，合并 " +
        merged.merged +
        " 笔，跳过 " +
        merged.skippedDuplicate +
        " 笔";
      const createdTotal = createdCategories + createdAccounts + createdRules;
      showToast(
        createdTotal > 0
          ? baseToast +
              "；补建分类 " +
              createdCategories +
              " / 账户 " +
              createdAccounts +
              " / 规则 " +
              createdRules
          : baseToast,
      );
      await loadBatches();
      await loadMetadata();
    } catch (error) {
      const reason = error instanceof Error ? error.message : "导入失败";
      const createdTotal = createdCategories + createdAccounts + createdRules;
      if (statsList.length > 0) {
        // 前序分片已落库：必须同步 UI 状态并如实报告部分成功，否则用户会误以为全部失败
        setImportResult(mergeReconcileStats(statsList));
      }
      if (statsList.length > 0 || createdTotal > 0) {
        // 元数据已补建或分片已落库：外部视图与本地元数据一律刷新，避免 UI 停留在旧状态
        onDataChanged();
        if (statsList.length > 0) {
          await loadBatches();
        }
        await loadMetadata();
      }
      if (statsList.length > 0) {
        setImportError(
          "前 " +
            statsList.length +
            " / " +
            totalChunks +
            " 批已落库，第 " +
            done +
            " 批失败：" +
            reason +
            "（再次点击导入将自动幂等跳过已落库记录）",
        );
      } else {
        setImportError(reason);
      }
    } finally {
      setImporting(false);
    }
  }, [
    api,
    entries,
    selected,
    importing,
    onDataChanged,
    showToast,
    loadBatches,
    loadMetadata,
    restoreMetadata,
    restorePlan,
    allDrafts,
    existingCategories,
    existingAccounts,
  ]);

  const resetAll = () => {
    setParsed([]);
    setPreviewItems([]);
    setPreviewStats(null);
    setSelected(new Set());
    setImportResult(null);
    setImportError(null);
    setActionFilter("all");
    setVisibleCount(PREVIEW_PAGE_SIZE);
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
        所有账单文件仅在浏览器本地解析，原始文件绝不上传服务器；只有标准化后的交易字段会提交用于去重与入账。
      </div>

      {/* 选档与拖拽区 */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs text-slate-500 dark:text-slate-400" htmlFor="import-source">
            来源识别
          </label>
          <select
            id="import-source"
            value={override}
            onChange={(event) => setOverride(event.target.value as StatementSourceOverride)}
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-sm"
          >
            {(Object.keys(SOURCE_OVERRIDE_LABELS) as StatementSourceOverride[]).map((key) => (
              <option key={key} value={key}>
                {SOURCE_OVERRIDE_LABELS[key]}
              </option>
            ))}
          </select>
          {parsed.length > 0 && (
            <button type="button" onClick={resetAll} className={BUTTON_SECONDARY}>
              清空重新选择
            </button>
          )}
        </div>

        <div
          onDragOver={(event) => {
            event.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragActive(false);
            void handleFiles(Array.from(event.dataTransfer.files));
          }}
          className={
            "rounded-xl border-2 border-dashed p-6 text-center transition " +
            (dragActive
              ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40"
              : "border-slate-200 dark:border-slate-700")
          }
        >
          <p className="text-sm text-slate-600 dark:text-slate-300">
            拖拽账单文件到此处，或点击下方按钮选择
          </p>
          <p className="mt-1 text-xs text-slate-400">
            支持微信 .xlsx / .csv、支付宝 .csv、银行 .csv（UTF-8 与 GB18030 自动识别），以及 JSON 备份 / 账单
          </p>
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.csv,.txt,.json"
            multiple
            className="hidden"
            onChange={(event) => {
              const files = event.target.files ? Array.from(event.target.files) : [];
              void handleFiles(files);
              event.target.value = "";
            }}
          />
          <button
            type="button"
            disabled={parsing}
            onClick={() => fileInputRef.current?.click()}
            className={BUTTON_PRIMARY + " mt-3"}
          >
            {parsing ? "正在本地解析…" : "选择账单文件"}
          </button>
        </div>
      </section>

      {/* Step 1 本地解析结果 */}
      {parsed.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">① 本地解析结果</h3>
          {parsed.map((file, index) => {
            const key = String(index) + ":" + file.filename;
            const expanded = expandedWarnings[key] === true;
            return (
              <div
                key={key}
                className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium break-all">{file.filename}</span>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5">
                      {file.detectedSourceType
                        ? SOURCE_TYPE_LABELS[file.detectedSourceType] ?? file.detectedSourceType
                        : "未识别来源"}
                    </span>
                    <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5">
                      {ENCODING_LABELS[file.encoding]}
                    </span>
                    <span className="rounded-full bg-emerald-100 dark:bg-emerald-950/60 px-2 py-0.5 text-emerald-700 dark:text-emerald-300 tabular-nums">
                      草稿 {file.drafts.length}
                    </span>
                    <span className="rounded-full bg-amber-100 dark:bg-amber-950/60 px-2 py-0.5 text-amber-700 dark:text-amber-300 tabular-nums">
                      警告 {file.warnings.length}
                    </span>
                  </div>
                </div>

                {file.error !== null && (
                  <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                    {file.error}
                  </div>
                )}

                {file.warnings.length > 0 && (
                  <div>
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedWarnings((prev) => ({ ...prev, [key]: !expanded }))
                      }
                      className="text-xs text-amber-600 dark:text-amber-400 underline"
                    >
                      {expanded ? "收起警告" : "展开警告明细"}
                    </button>
                    {expanded && (
                      <ul className="mt-1 space-y-1 text-xs text-slate-500 dark:text-slate-400">
                        {file.warnings.slice(0, 50).map((warning, warningIndex) => (
                          <li key={warningIndex} className="break-all">
                            {warning.line !== undefined ? "第 " + warning.line + " 行：" : ""}
                            {warning.reason}
                            {warning.rawSnippet ? " · " + warning.rawSnippet : ""}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}

      {/* JSON 备份元数据恢复 */}
      {restorePlan !== null && (
        <section className="rounded-xl border border-sky-200 dark:border-sky-900/60 bg-sky-50 dark:bg-sky-950/40 p-4 space-y-2">
          <h3 className="text-sm font-semibold text-sky-700 dark:text-sky-300">
            JSON 备份元数据恢复
          </h3>
          <p className="text-xs text-sky-700 dark:text-sky-300 tabular-nums">
            待补建 {restorePlan.toCreateCount} 项 · 分类{" "}
            {restorePlan.parentsToCreate.length + restorePlan.childrenToCreate.length} · 账户{" "}
            {restorePlan.accountsToCreate.length} · 自动分类规则 {restorePlan.rulesToCreate.length} ·
            已跳过 {restorePlan.skippedCount} 项
          </p>
          <label className="flex items-center gap-2 text-xs text-sky-700 dark:text-sky-300">
            <input
              type="checkbox"
              checked={restoreMetadata}
              onChange={(event) => setRestoreMetadata(event.target.checked)}
            />
            导入前自动幂等补建缺失的分类、账户与规则，并自动重映射流水引用
          </label>
        </section>
      )}

      {/* Step 2 服务端只读预检 */}
      {allDrafts.length > 0 && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">② 服务端预检（只读，不会写入账本）</h3>
            {previewError !== null && (
              <button
                type="button"
                onClick={() => setPreviewNonce((value) => value + 1)}
                className={BUTTON_SECONDARY}
              >
                重试预检
              </button>
            )}
          </div>

          {previewError !== null && (
            <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              预检失败：{previewError}
            </div>
          )}

          {previewLoading && <p className="text-xs text-slate-400">正在分片预检…</p>}

          {previewStats !== null && (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 p-3">
                <p className="text-xs text-emerald-700 dark:text-emerald-300">预计新增</p>
                <p className="mt-1 text-xl font-semibold text-emerald-700 dark:text-emerald-300 tabular-nums">
                  {previewStats.inserted}
                </p>
              </div>
              <div className="rounded-xl border border-sky-200 dark:border-sky-900/60 bg-sky-50 dark:bg-sky-950/40 p-3">
                <p className="text-xs text-sky-700 dark:text-sky-300">跨源合并补强</p>
                <p className="mt-1 text-xl font-semibold text-sky-700 dark:text-sky-300 tabular-nums">
                  {previewStats.merged}
                </p>
                <p className="text-[11px] text-sky-600 dark:text-sky-400 tabular-nums">
                  其中商户补强 {previewStats.enrichedMerchants} 笔
                </p>
              </div>
              <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 p-3">
                <p className="text-xs text-amber-700 dark:text-amber-300">疑似重复待确认</p>
                <p className="mt-1 text-xl font-semibold text-amber-700 dark:text-amber-300 tabular-nums">
                  {previewStats.flaggedPendingReview}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 p-3">
                <p className="text-xs text-slate-600 dark:text-slate-300">重复跳过</p>
                <p className="mt-1 text-xl font-semibold text-slate-600 dark:text-slate-300 tabular-nums">
                  {previewStats.skippedDuplicate}
                </p>
              </div>
            </div>
          )}

          {previewItems.length > 0 && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 space-y-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {(["all", "inserted", "merged_draft", "flagged_pending_review", "skipped_duplicate"] as const).map(
                  (filter) => (
                    <button
                      key={filter}
                      type="button"
                      onClick={() => {
                        setActionFilter(filter);
                        setVisibleCount(PREVIEW_PAGE_SIZE);
                      }}
                      className={
                        "rounded-full px-2.5 py-1 text-xs font-medium " +
                        (actionFilter === filter
                          ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                          : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300")
                      }
                    >
                      {filter === "all" ? "全部" : ACTION_LABELS[filter]}
                    </button>
                  ),
                )}
                <span className="ml-auto flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => selectFiltered(true)}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1 text-xs"
                  >
                    全选当前筛选
                  </button>
                  <button
                    type="button"
                    onClick={() => selectFiltered(false)}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 px-2 py-1 text-xs"
                  >
                    取消当前筛选
                  </button>
                </span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-slate-500 dark:text-slate-400">
                    <tr>
                      <th className="py-1.5 pr-2" />
                      <th className="py-1.5 pr-2">动作</th>
                      <th className="py-1.5 pr-2">日期</th>
                      <th className="py-1.5 pr-2">最终商户</th>
                      <th className="py-1.5 pr-2">预匹配分类</th>
                      <th className="py-1.5 pr-2">交易类型</th>
                      <th className="py-1.5 text-right">金额</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleItems.map((item) => {
                      const draft = allDrafts[item.index];
                      if (!draft) {
                        return null;
                      }
                      return (
                        <tr key={item.index} className="border-t border-slate-100 dark:border-slate-800">
                          <td className="py-1.5 pr-2">
                            <input
                              type="checkbox"
                              checked={selected.has(item.index)}
                              onChange={() => toggleRow(item.index)}
                              aria-label={"选择第 " + (item.index + 1) + " 笔"}
                            />
                          </td>
                          <td className="py-1.5 pr-2">
                            <span
                              className={
                                "rounded-full px-2 py-0.5 text-[11px] " + ACTION_BADGES[item.action]
                              }
                            >
                              {ACTION_LABELS[item.action]}
                            </span>
                          </td>
                          <td className="py-1.5 pr-2 whitespace-nowrap">
                            {formatDateTime(draft.occurredAt)}
                          </td>
                          <td className="py-1.5 pr-2">
                            {item.enrichedFromMerchant
                              ? item.enrichedFromMerchant + " → " + item.finalMerchant
                              : item.finalMerchant || draft.merchant}
                          </td>
                          <td className="py-1.5 pr-2">
                            {item.suggestedCategoryId
                              ? categoryNames.get(item.suggestedCategoryId) ?? "已匹配分类"
                              : "未分类"}
                          </td>
                          <td className="py-1.5 pr-2">
                            {TX_TYPE_LABELS[item.suggestedTxType] ?? item.suggestedTxType}
                          </td>
                          <td className="py-1.5 text-right tabular-nums">
                            {draft.direction === "out" ? "-" : "+"}
                            {formatCents(draft.amountCents)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {filteredItems.length > visibleCount && (
                <button
                  type="button"
                  onClick={() => setVisibleCount((value) => value + PREVIEW_PAGE_SIZE)}
                  className={BUTTON_SECONDARY}
                >
                  加载更多（+{PREVIEW_PAGE_SIZE}）
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {/* Step 3 分片确认导入 */}
      {(previewItems.length > 0 || (restoreMetadata && pendingMetadataTotal > 0)) && (
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
          <h3 className="text-sm font-semibold">③ 确认导入</h3>
          <button
            type="button"
            disabled={
              (selected.size === 0 && !(restoreMetadata && pendingMetadataTotal > 0)) ||
              importing
            }
            onClick={() => void handleImport()}
            className={BUTTON_PRIMARY}
          >
            确认导入已选 {selected.size} 笔
          </button>

          {importing && (
            <div className="space-y-1">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                正在导入第 {importProgress.current} / {importProgress.total} 批…
              </p>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                <div
                  className="h-full bg-emerald-600 transition-all"
                  style={{
                    width:
                      importProgress.total === 0
                        ? "0%"
                        : Math.round((importProgress.current / importProgress.total) * 100) + "%",
                  }}
                />
              </div>
            </div>
          )}

          {importError !== null && (
            <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              导入失败：{importError}
            </div>
          )}

          {importResult !== null && (
            <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 p-3 space-y-2">
              <p className="text-sm font-semibold text-emerald-700 dark:text-emerald-300">
                已完成落库
              </p>
              <p className="text-xs text-emerald-700 dark:text-emerald-300 tabular-nums">
                提交 {importResult.totalInput} 笔 · 新增 {importResult.inserted} · 合并{" "}
                {importResult.merged} · 待确认 {importResult.flaggedPendingReview} · 重复跳过{" "}
                {importResult.skippedDuplicate}
              </p>
              {onNavigate && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => onNavigate("inbox")}
                    className={BUTTON_SECONDARY}
                  >
                    前往待确认收件匣
                  </button>
                  <button
                    type="button"
                    onClick={() => onNavigate("transactions")}
                    className={BUTTON_SECONDARY}
                  >
                    查看流水明细
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* 最近导入批次 */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
        <h3 className="text-sm font-semibold">最近导入批次</h3>
        {batches.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">暂无导入记录</p>
        ) : (
          <ul className="space-y-2">
            {batches.map((batch) => (
              <li
                key={batch.id}
                className="rounded-lg border border-slate-100 dark:border-slate-800 px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium break-all">{batch.filename}</span>
                  <span className="text-slate-400">{formatDateTime(batch.createdAt)}</span>
                </div>
                <p className="mt-1 text-slate-500 dark:text-slate-400 tabular-nums">
                  {SOURCE_TYPE_LABELS[batch.sourceType] ?? batch.sourceType} · 共 {batch.totalCount} 笔 ·
                  新增 {batch.insertedCount} · 合并 {batch.mergedCount} · 跳过 {batch.skippedCount}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
