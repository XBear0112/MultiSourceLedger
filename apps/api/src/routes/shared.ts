import type {
  Category,
  IngestDraft,
  LedgerRepository,
  SessionRecord,
  SourceType,
  TxDirection,
  TxType,
} from "@ledger/core";
import type { Env } from "../index.ts";

export const MAX_BATCH_DRAFTS = 500;

/** 单一事实来源：入账端口、批次校验与筛选白名单共用同一份集合。 */
export const ALLOWED_SOURCE_TYPES: ReadonlySet<string> = new Set<SourceType>([
  "manual_web",
  "ios_shortcut_manual",
  "ios_shortcut_ocr",
  "ios_shortcut_sms",
  "wechat_csv",
  "alipay_csv",
  "bank_csv",
  "bank_email",
  "webhook_custom",
]);
export const ALLOWED_DIRECTIONS: ReadonlySet<string> = new Set<TxDirection>(["out", "in"]);
export const ALLOWED_TX_TYPES: ReadonlySet<string> = new Set<TxType>(["expense", "income", "transfer", "refund"]);

export interface RouteDeps {
  resolveRepository: (c: { env?: Env }) => LedgerRepository | null;
  resolveSession: (
    c: { req: { header: (name: string) => string | undefined }; env?: Env },
    repo: LedgerRepository | null,
  ) => Promise<SessionRecord | null>;
  nowIso: () => string;
}

export type BatchDraftsValidation =
  | { ok: true; drafts: IngestDraft[] }
  | { ok: false; error: string };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 批次草稿校验（POST /api/ingest/batch 与 POST /api/ingest/preview 共用同一份规则）。 */
export function validateBatchDrafts(parsedBody: Record<string, unknown>): BatchDraftsValidation {
  const rawDrafts = parsedBody.drafts;
  if (!Array.isArray(rawDrafts) || rawDrafts.length < 1 || rawDrafts.length > MAX_BATCH_DRAFTS) {
    return { ok: false, error: `drafts must be an array of 1..${MAX_BATCH_DRAFTS} items` };
  }

  const drafts: IngestDraft[] = [];
  for (let index = 0; index < rawDrafts.length; index += 1) {
    const raw: unknown = rawDrafts[index];
    if (!isPlainObject(raw)) {
      return { ok: false, error: `drafts[${index}] must be an object` };
    }
    const draftSourceType = typeof raw.sourceType === "string" ? raw.sourceType : "";
    if (!ALLOWED_SOURCE_TYPES.has(draftSourceType)) {
      return { ok: false, error: `drafts[${index}].sourceType is invalid` };
    }
    const occurredAt = typeof raw.occurredAt === "string" ? raw.occurredAt.trim() : "";
    if (!occurredAt || Number.isNaN(Date.parse(occurredAt))) {
      return { ok: false, error: `drafts[${index}].occurredAt must be a valid ISO-8601 timestamp` };
    }
    const amountCents = raw.amountCents;
    if (typeof amountCents !== "number" || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
      return { ok: false, error: `drafts[${index}].amountCents must be a positive safe integer` };
    }
    const direction = typeof raw.direction === "string" ? raw.direction : "";
    const txType = typeof raw.txType === "string" ? raw.txType : "";
    if (!ALLOWED_DIRECTIONS.has(direction) || !ALLOWED_TX_TYPES.has(txType)) {
      return { ok: false, error: `drafts[${index}] has an invalid direction or txType` };
    }
    if (typeof raw.merchant !== "string") {
      return { ok: false, error: `drafts[${index}].merchant must be a string` };
    }

    drafts.push({
      sourceType: draftSourceType as SourceType,
      sourceRef: typeof raw.sourceRef === "string" ? raw.sourceRef : undefined,
      occurredAt,
      amountCents,
      currency:
        typeof raw.currency === "string" && raw.currency.trim()
          ? raw.currency.trim().toUpperCase()
          : "CNY",
      direction: direction as TxDirection,
      txType: txType as TxType,
      merchant: raw.merchant,
      accountHint: typeof raw.accountHint === "string" ? raw.accountHint : undefined,
      categoryHint: typeof raw.categoryHint === "string" ? raw.categoryHint : undefined,
      ...(typeof raw.accountId === "string" && raw.accountId.trim()
        ? { accountId: raw.accountId.trim() }
        : {}),
      ...(typeof raw.categoryId === "string" && raw.categoryId.trim()
        ? { categoryId: raw.categoryId.trim() }
        : {}),
      note: typeof raw.note === "string" ? raw.note : undefined,
      rawPayload: typeof raw.rawPayload === "string" ? raw.rawPayload : undefined,
    });
  }

  return { ok: true, drafts };
}

/** 展开分类及其全部后代（含环保护），用于 includeSubcategories 下钻。 */
export function collectCategoryIdsWithDescendants(
  categories: ReadonlyArray<Category>,
  rootId: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const category of categories) {
    if (!category.parentId) {
      continue;
    }
    const list = childrenByParent.get(category.parentId) ?? [];
    list.push(category.id);
    childrenByParent.set(category.parentId, list);
  }

  const result: string[] = [];
  const seen = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    result.push(id);
    for (const child of childrenByParent.get(id) ?? []) {
      stack.push(child);
    }
  }
  return result;
}

export function parseBooleanQuery(
  raw: string | undefined,
  field: string,
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (raw === "true" || raw === "1") {
    return { ok: true, value: true };
  }
  if (raw === "false" || raw === "0") {
    return { ok: true, value: false };
  }
  return { ok: false, error: `${field} must be 'true' | 'false' | '1' | '0'` };
}
