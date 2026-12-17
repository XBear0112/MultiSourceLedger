import { useMemo, useState } from "react";
import { formatCents, type CategoryBreakdownItem } from "@ledger/core";
import { buildDonutSlices, UNCATEGORIZED_COLOR, type DonutSlice } from "../../lib/analytics-helpers";

const SIZE = 220;
const STROKE = 34;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export interface CategoryDonutChartProps {
  items: ReadonlyArray<CategoryBreakdownItem>;
  totalCents: number;
  onDrillDown: (categoryId: string | null) => void;
}

/**
 * 响应式纯 SVG 分类占比圆环（stroke-dasharray / stroke-dashoffset 方案，天然支持 100% 满圆）。
 * 圆环视觉仍把第 7 名以后合并为「其他分类」保持清爽；
 * 但图例支持展开「其他分类」的尾部分类明细，点击任一真实分类（含未分类）皆可下钻。
 */
export function CategoryDonutChart({ items, totalCents, onDrillDown }: CategoryDonutChartProps) {
  const slices = useMemo(() => buildDonutSlices(items), [items]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [otherExpanded, setOtherExpanded] = useState(false);
  const active = slices.find((slice) => slice.key === activeKey) ?? null;

  if (slices.length === 0) {
    return (
      <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
        当前区间暂无支出记录
      </div>
    );
  }

  const activate = (slice: DonutSlice) => {
    setActiveKey((previous) => (previous === slice.key ? null : slice.key));
    if (slice.isOther) {
      // 圆环上的「其他分类」只展开/收起尾部分类，不直接下钻（合并项无单一 categoryId）
      setOtherExpanded((value) => !value);
      return;
    }
    onDrillDown(slice.categoryId);
  };

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
      <div className="relative mx-auto h-56 w-56 shrink-0">
        <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="h-full w-full" role="img" aria-label="分类占比">
          <g transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}>
            {slices.map((slice) => {
              const length = slice.share * CIRCUMFERENCE;
              const isActive = active?.key === slice.key;
              return (
                <circle
                  key={slice.key}
                  cx={SIZE / 2}
                  cy={SIZE / 2}
                  r={RADIUS}
                  fill="none"
                  stroke={slice.color}
                  strokeWidth={isActive ? STROKE + 6 : STROKE}
                  strokeDasharray={`${length} ${Math.max(0, CIRCUMFERENCE - length)}`}
                  strokeDashoffset={-slice.startRatio * CIRCUMFERENCE}
                  className="cursor-pointer transition-all"
                  onMouseEnter={() => setActiveKey(slice.key)}
                  onClick={() => activate(slice)}
                />
              );
            })}
          </g>
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center">
          <span className="truncate max-w-full text-xs text-slate-500 dark:text-slate-400">
            {active ? active.categoryName : "总支出"}
          </span>
          <span className="mt-1 text-lg font-semibold tabular-nums">
            ¥{formatCents(active ? active.amountCents : totalCents)}
          </span>
          {active && (
            <span className="mt-0.5 text-[11px] tabular-nums text-slate-400">
              {(active.share * 100).toFixed(1)}%
            </span>
          )}
        </div>
      </div>

      <ul className="flex-1 space-y-1">
        {slices.map((slice) => (
          <li key={slice.key}>
            <button
              type="button"
              onMouseEnter={() => setActiveKey(slice.key)}
              onClick={() => activate(slice)}
              aria-expanded={slice.isOther ? otherExpanded : undefined}
              className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition ${
                active?.key === slice.key
                  ? "bg-slate-100 dark:bg-slate-800"
                  : "hover:bg-slate-50 dark:hover:bg-slate-800/60"
              }`}
            >
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: slice.color }}
              />
              <span className="shrink-0">{slice.icon}</span>
              <span className="min-w-0 flex-1 truncate">
                {slice.categoryName}
                {slice.isOther ? (otherExpanded ? "（点击收起）" : "（点击展开全部）") : ""}
              </span>
              <span className="shrink-0 tabular-nums text-slate-500 dark:text-slate-400">
                {(slice.share * 100).toFixed(1)}%
              </span>
              <span className="shrink-0 font-medium tabular-nums">¥{formatCents(slice.amountCents)}</span>
            </button>

            {slice.isOther && otherExpanded && (slice.children ?? []).length > 0 && (
              <ul className="mt-1 ml-4 space-y-1 border-l border-slate-200 dark:border-slate-700 pl-2">
                {(slice.children ?? []).map((child) => (
                  <li key={child.categoryId ?? "__uncategorized__"}>
                    <button
                      type="button"
                      onClick={() => onDrillDown(child.categoryId)}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition hover:bg-slate-50 dark:hover:bg-slate-800/60"
                    >
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor:
                            child.categoryId === null
                              ? UNCATEGORIZED_COLOR
                              : child.color.trim() !== ""
                                ? child.color
                                : UNCATEGORIZED_COLOR,
                        }}
                      />
                      <span className="shrink-0">{child.icon}</span>
                      <span className="min-w-0 flex-1 truncate">{child.categoryName}</span>
                      <span className="shrink-0 tabular-nums text-slate-500 dark:text-slate-400">
                        {(child.share * 100).toFixed(1)}%
                      </span>
                      <span className="shrink-0 font-medium tabular-nums">
                        ¥{formatCents(child.amountCents)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
