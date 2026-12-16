import type { Category, TxDirection, TxType } from "../domain/transaction.ts";

/** BYOK 纯文字 LLM 分类输入（纯核心，零平台依赖） */
export interface LlmClassifyInput {
  merchant: string;
  amountCents?: number;
  direction?: TxDirection;
  txType?: TxType;
  note?: string;
  /** 白名单分类：模型返回的 categoryId 必须命中其中之一，否则视为幻觉 */
  categories: Category[];
}

/** LLM 分类建议（已通过防幻觉与夹限校验） */
export interface LlmClassifySuggestion {
  categoryId: string | null;
  txType: TxType | null;
  /** 0..1 */
  confidence: number;
  reason?: string | null;
}

/** 可抽换的纯文字 LLM 分类接缝：任何失败都必须降级为 null，绝不抛出到调用方 */
export interface TextLlmClassifier {
  suggest(input: LlmClassifyInput): Promise<LlmClassifySuggestion | null>;
}
