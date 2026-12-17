import { useCallback, useState } from "react";
import type { ApiClient } from "../lib/api";
import {
  buildExportQuery,
  type ExportFormat,
  type ExportScope,
} from "../lib/export-helpers";

export interface ExportBackupPanelProps {
  api: ApiClient;
  showToast: (text: string) => void;
}

const BUTTON_PRIMARY =
  "w-full rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50";
const INPUT_CLASS =
  "w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm";

export function ExportBackupPanel({ api, showToast }: ExportBackupPanelProps) {
  const [scope, setScope] = useState<ExportScope>("all");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [downloading, setDownloading] = useState<ExportFormat | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleExport = useCallback(
    async (format: ExportFormat) => {
      const query = buildExportQuery({ format, scope, customFrom, customTo });
      if (!query.ok) {
        setError(query.error);
        return;
      }

      setError(null);
      setDownloading(format);
      try {
        const { blob, filename } = await api.downloadExport(query.params);
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        anchor.rel = "noopener";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => {
          URL.revokeObjectURL(url);
        }, 1000);
        showToast("已开始下载：" + filename);
      } catch (err) {
        setError(err instanceof Error ? err.message : "导出失败，请稍后重试");
      } finally {
        setDownloading(null);
      }
    },
    [api, showToast, scope, customFrom, customTo],
  );

  const busy = downloading !== null;

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold">数据导出与备份</h3>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          一键导出完整备份或流水表，文件直接下载到本机。
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {(
          [
            { id: "all", label: "导出全量" },
            { id: "custom", label: "按时间区间导出" },
          ] as const
        ).map((option) => (
          <button
            key={option.id}
            type="button"
            onClick={() => {
              setScope(option.id);
              setError(null);
            }}
            className={`shrink-0 rounded-full px-3 py-1.5 text-xs font-medium transition ${
              scope === option.id
                ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                : "bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300"
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>

      {scope === "custom" && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <label className="space-y-1 text-xs text-slate-600 dark:text-slate-300">
            <span>开始日期（含当日）</span>
            <input
              type="date"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <label className="space-y-1 text-xs text-slate-600 dark:text-slate-300">
            <span>结束日期（含当日）</span>
            <input
              type="date"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <p className="sm:col-span-2 text-[11px] text-slate-400">
            可只填一侧：仅填开始日期表示从该日起至今，仅填结束日期表示截至该日。
          </p>
        </div>
      )}

      {error !== null && (
        <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          导出失败：{error}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
          <div className="space-y-1">
            <h4 className="text-sm font-semibold">JSON 完整备份</h4>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              包含分类、账户（含已归档）、自动分类规则与流水，绝不含登录 Session 与 Webhook 密钥。
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleExport("json")}
            className={BUTTON_PRIMARY}
          >
            {downloading === "json" ? "导出中…" : "导出 JSON 备份"}
          </button>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
          <div className="space-y-1">
            <h4 className="text-sm font-semibold">CSV 流水表</h4>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              UTF-8 BOM 编码（Excel 双击不乱码），自动防 CSV 公式注入，并展开一级/二级分类与账户名。
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleExport("csv")}
            className={BUTTON_PRIMARY}
          >
            {downloading === "csv" ? "导出中…" : "导出 CSV 流水"}
          </button>
        </div>
      </div>
    </section>
  );
}
