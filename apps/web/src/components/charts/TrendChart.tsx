import { useMemo, useState } from "react";
import { formatCents, type AnalyticsGranularity, type TrendBucket } from "@ledger/core";
import { buildTrendLayout, resolveActiveTrendIndex } from "../../lib/analytics-helpers";

const WIDTH = 640;
const HEIGHT = 200;
const PAD_TOP = 8;
const PAD_BOTTOM = 24;
const PLOT_HEIGHT = HEIGHT - PAD_TOP - PAD_BOTTOM;

export interface TrendChartProps {
  buckets: ReadonlyArray<TrendBucket>;
  granularity: AnalyticsGranularity;
}

/** 响应式纯 SVG 收支趋势分组柱状图：点击 / 悬停任一桶高亮并显示当期摘要 */
export function TrendChart({ buckets, granularity }: TrendChartProps) {
  const layout = useMemo(() => buildTrendLayout(buckets, granularity), [buckets, granularity]);
  const [selectedBucket, setSelectedBucket] = useState<string | null>(null);

  const points = layout.points;
  if (points.length === 0) {
    return (
      <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
        当前区间暂无收支趋势
      </div>
    );
  }

  // 切换区间后旧 selectedBucket 不在当前 points 内：回退到「最后一个有交易的桶」，而非索引 0
  const activeIndex = resolveActiveTrendIndex(points, selectedBucket);
  const active = points[activeIndex] ?? points[0];
  if (active === undefined) {
    return null;
  }
  const groupWidth = WIDTH / points.length;
  const barWidth = Math.max(2, Math.min(18, groupWidth * 0.34));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-slate-50 dark:bg-slate-800/60 px-3 py-2 text-xs">
        <span className="font-medium tabular-nums">{active.bucket}</span>
        <span className="tabular-nums text-rose-600 dark:text-rose-400">
          支出 ¥{formatCents(active.expenseCents)}
        </span>
        <span className="tabular-nums text-emerald-600 dark:text-emerald-400">
          收入 ¥{formatCents(active.incomeCents)}
        </span>
        <span className="tabular-nums text-slate-500 dark:text-slate-400">
          退款 ¥{formatCents(active.refundCents)}
        </span>
        <span className="tabular-nums text-slate-600 dark:text-slate-300">
          净结余 {active.netCents < 0 ? "-" : ""}¥{formatCents(Math.abs(active.netCents))}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="h-56 w-full"
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label="收支趋势"
      >
        <line
          x1={0}
          x2={WIDTH}
          y1={PAD_TOP + PLOT_HEIGHT / 2}
          y2={PAD_TOP + PLOT_HEIGHT / 2}
          className="stroke-slate-200 dark:stroke-slate-700"
          strokeWidth={1}
        />
        <line
          x1={0}
          x2={WIDTH}
          y1={PAD_TOP + PLOT_HEIGHT}
          y2={PAD_TOP + PLOT_HEIGHT}
          className="stroke-slate-300 dark:stroke-slate-600"
          strokeWidth={1}
        />
        {points.map((point, index) => {
          const center = index * groupWidth + groupWidth / 2;
          const expenseHeight = point.expenseRatio * PLOT_HEIGHT;
          const incomeHeight = point.incomeRatio * PLOT_HEIGHT;
          const isActive = point.bucket === active.bucket;
          return (
            <g
              key={point.bucket}
              className="cursor-pointer"
              onMouseEnter={() => setSelectedBucket(point.bucket)}
              onClick={() => setSelectedBucket(point.bucket)}
            >
              <rect
                x={center - barWidth - 1}
                y={PAD_TOP + PLOT_HEIGHT - expenseHeight}
                width={barWidth}
                height={Math.max(0, expenseHeight)}
                className="fill-rose-500"
                opacity={isActive ? 1 : 0.65}
              />
              <rect
                x={center + 1}
                y={PAD_TOP + PLOT_HEIGHT - incomeHeight}
                width={barWidth}
                height={Math.max(0, incomeHeight)}
                className="fill-emerald-500"
                opacity={isActive ? 1 : 0.65}
              />
              <rect
                x={index * groupWidth}
                y={PAD_TOP}
                width={groupWidth}
                height={PLOT_HEIGHT}
                fill="transparent"
              />
            </g>
          );
        })}
        {layout.tickIndices.map((index) => {
          const point = points[index];
          if (point === undefined) {
            return null;
          }
          return (
            <text
              key={`tick-${point.bucket}`}
              x={index * groupWidth + groupWidth / 2}
              y={HEIGHT - 8}
              textAnchor="middle"
              className="fill-slate-400 dark:fill-slate-500"
              fontSize={10}
            >
              {point.label}
            </text>
          );
        })}
      </svg>
    </div>
  );
}
