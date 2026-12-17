import type { SourceType } from "../domain/transaction.ts";

export type AnalyticsGranularity = "day" | "month";

export interface AnalyticsSummary {
  expenseCents: number;
  incomeCents: number;
  refundCents: number;
  netCents: number;
  includedCount: number;
  dailyAvgExpenseCents: number;
}

export interface AnalyticsComparison {
  previousFrom: string;
  previousTo: string;
  previous: AnalyticsSummary;
  expenseDeltaCents: number;
  expenseDeltaRatio: number | null;
  incomeDeltaCents: number;
  incomeDeltaRatio: number | null;
  netDeltaCents: number;
}

export interface CategoryBreakdownItem {
  categoryId: string | null;
  categoryName: string;
  icon: string;
  color: string;
  amountCents: number;
  count: number;
  share: number;
  subcategoryIds: string[];
}

export interface TrendBucket {
  bucket: string;
  expenseCents: number;
  incomeCents: number;
  refundCents: number;
  netCents: number;
  count: number;
}

export interface MerchantRankItem {
  merchant: string;
  amountCents: number;
  count: number;
}

export interface LargeExpenseItem {
  id: string;
  occurredAt: string;
  merchant: string;
  amountCents: number;
  categoryId: string | null;
  categoryName: string;
  accountId: string | null;
  sourceType: SourceType;
  note: string;
}

export interface AnalyticsReport {
  range: {
    from: string;
    to: string;
    granularity: AnalyticsGranularity;
    tzOffsetMinutes: number;
    dayCount: number;
  };
  summary: AnalyticsSummary;
  comparison: AnalyticsComparison;
  categoryBreakdown: CategoryBreakdownItem[];
  trend: TrendBucket[];
  topMerchants: MerchantRankItem[];
  largeExpenses: LargeExpenseItem[];
}

