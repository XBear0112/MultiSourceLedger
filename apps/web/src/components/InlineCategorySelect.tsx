import type { Category } from "@ledger/core";

export interface InlineCategorySelectProps {
  value: string | null;
  categories: ReadonlyArray<Category>;
  disabled?: boolean;
  onChange: (categoryId: string | null) => void;
}

/**
 * 紧凑型行内分类下拉选择器（用于总览与流水明细一键改类）。
 * - 移动端保持 text-base（≥16px），避免 iOS WebKit 自动放大视口（LESSONS.md）
 * - 阻止 click / keydown 冒泡，避免触发外层行点击打开详情抽屉
 */
export function InlineCategorySelect({
  value,
  categories,
  disabled = false,
  onChange,
}: InlineCategorySelectProps) {
  const isUncategorized = value === null || value === "";

  return (
    <select
      aria-label="修改分类"
      value={value ?? ""}
      disabled={disabled}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onChange={(event) => {
        event.stopPropagation();
        const next = event.target.value;
        onChange(next === "" ? null : next);
      }}
      className={`max-w-[10rem] truncate rounded-full border px-2 py-0.5 text-base md:text-[11px] font-medium outline-none transition cursor-pointer disabled:opacity-50 ${
        isUncategorized
          ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
          : "border-slate-200 bg-slate-100 text-slate-700 hover:border-emerald-400 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-emerald-500"
      }`}
    >
      <option value="">未分类</option>
      {categories.map((category) => (
        <option key={category.id} value={category.id}>
          {category.icon} {category.name}
        </option>
      ))}
    </select>
  );
}
