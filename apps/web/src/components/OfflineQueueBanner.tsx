import { useState } from "react";
import { formatQueuedAmount, type QueuedQuickAddItem } from "../lib/offline-queue";

export interface OfflineQueueBannerProps {
  isOnline: boolean;
  queue: ReadonlyArray<QueuedQuickAddItem>;
  flushing: boolean;
  onRetryAll: () => void;
  onRetryItem: (id: string) => void;
  onRemoveItem: (id: string) => void;
}

/**
 * M4-D 顶部离线状态与待同步队列横幅。
 * 在线且队列为空时返回 null（零占位）。
 */
export function OfflineQueueBanner({
  isOnline,
  queue,
  flushing,
  onRetryAll,
  onRetryItem,
  onRemoveItem,
}: OfflineQueueBannerProps) {
  const [expanded, setExpanded] = useState(false);

  if (isOnline && queue.length === 0) {
    return null;
  }

  const pending = queue.filter((item) => item.state === "pending");
  const failed = queue.filter((item) => item.state === "failed_permanent");

  return (
    <div className="mb-4 space-y-2">
      {!isOnline && (
        <div
          role="status"
          className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          当前处于离线状态：手工快记会先进入本地待同步队列，联网后自动补记，不会丢账。
        </div>
      )}

      {pending.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2">
          <span className="text-xs text-slate-700 dark:text-slate-200">
            待同步 <strong className="tabular-nums">{pending.length}</strong> 笔离线记账
          </span>
          <button
            type="button"
            disabled={flushing || !isOnline}
            onClick={onRetryAll}
            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            {flushing ? "同步中…" : "立即重试"}
          </button>
        </div>
      )}

      {failed.length > 0 && (
        <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-rose-700 dark:text-rose-300">
              有 <strong className="tabular-nums">{failed.length}</strong> 笔离线记账同步失败（需人工处理）
            </span>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((previous) => !previous)}
              className="rounded-lg border border-rose-200 dark:border-rose-900/60 px-2.5 py-1 text-xs text-rose-700 dark:text-rose-300"
            >
              {expanded ? "收起" : "查看"}
            </button>
          </div>

          {expanded && (
            <ul className="mt-2 space-y-2">
              {failed.map((item) => (
                <li
                  key={item.id}
                  className="rounded-lg bg-white/80 dark:bg-slate-900/60 px-2.5 py-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-slate-700 dark:text-slate-200">
                      {item.payload.merchant || "（未填商户）"}
                    </span>
                    <span className="shrink-0 font-medium tabular-nums text-slate-900 dark:text-slate-100">
                      ¥ {formatQueuedAmount(item.payload.amount)}
                    </span>
                  </div>
                  {item.lastError && (
                    <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-300">
                      失败原因：{item.lastError}
                    </p>
                  )}
                  <div className="mt-1.5 flex gap-2">
                    <button
                      type="button"
                      disabled={flushing || !isOnline}
                      onClick={() => onRetryItem(item.id)}
                      className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-[11px] text-slate-700 dark:text-slate-200 disabled:opacity-50"
                    >
                      重试
                    </button>
                    <button
                      type="button"
                      onClick={() => onRemoveItem(item.id)}
                      className="rounded-lg border border-rose-200 dark:border-rose-900/60 px-2.5 py-1 text-[11px] text-rose-700 dark:text-rose-300"
                    >
                      删除
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
