/**
 * 浏览器端批量账单导入工作台 —— 零 DOM 纯逻辑层（可在 Node Vitest 直接单测）。
 *
 * 严格复用 @ledger/core 既有的解析器插件与 .xlsx 解析器，
 * 前端绝不重复手写微信／支付宝／银行解析逻辑。
 */
import { parseJsonStatement, type JsonBackupMetadata } from "./json-import";
import {
  alipayCsvParser,
  bankCsvParser,
  computeSourceHash,
  isXlsxBuffer,
  reconcileIngestDrafts,
  parseXlsxToCsv,
  wechatCsvParser,
  type IngestDraft,
  type IngestPreviewItem,
  type IngestPreviewResult,
  type ParseWarning,
  type ParserPlugin,
  type ReconcileStats,
  type SourceType,
} from "@ledger/core";

export type StatementContainer = "xlsx" | "csv" | "json";
export type StatementEncoding = "xlsx" | "utf-8" | "gb18030" | "json";

export interface DecodedStatement {
  text: string;
  container: StatementContainer;
  encoding: StatementEncoding;
}

export type StatementSourceOverride = "auto" | "wechat_csv" | "alipay_csv" | "bank_csv" | "json";

export interface ParsedStatement {
  filename: string;
  /** 自动识别（或手动指定）到的来源类型；未命中任何解析器时为 null */
  detectedSourceType: SourceType | null;
  container: StatementContainer;
  encoding: StatementEncoding;
  drafts: IngestDraft[];
  warnings: ParseWarning[];
  /** 解析失败或格式无法识别时的中文错误；成功时为 null */
  error: string | null;
  /** JSON 路由命中时记录子类型 */
  jsonKind?: "backup_v1" | "drafts_array";
  /** ExportJsonBundle v1 携带的分类 / 账户 / 规则元数据 */
  backupMetadata?: JsonBackupMetadata | null;
}

/** 单批写入 / 预检的最大笔数（D1 单次请求体与耗时上限） */
export const MAX_IMPORT_CHUNK_SIZE = 500;
/** 预览明细表每次展示的行数（避免千笔表格卡顿） */
export const PREVIEW_PAGE_SIZE = 50;

export const SOURCE_OVERRIDE_LABELS: Readonly<Record<StatementSourceOverride, string>> = {
  auto: "自动识别",
  wechat_csv: "微信账单",
  alipay_csv: "支付宝账单",
  bank_csv: "银行账单",
  json: "JSON 备份 / 账单",
};

export const ENCODING_LABELS: Readonly<Record<StatementEncoding, string>> = {
  xlsx: "XLSX",
  "utf-8": "UTF-8",
  gb18030: "GB18030",
  json: "JSON",
};

/**
 * 路由顺序：微信 → 支付宝 → 银行兜底。
 * 兜底解析器绝不早于平台专属解析器执行（见 LESSONS.md「兜底型解析器的 canParse 必须先排除平台专属插件」）。
 */
const ORDERED_PARSERS: ReadonlyArray<ParserPlugin> = [
  wechatCsvParser,
  alipayCsvParser,
  bankCsvParser,
];

const PARSER_BY_OVERRIDE: Readonly<
  Record<Exclude<StatementSourceOverride, "auto" | "json">, ParserPlugin>
> = {
  wechat_csv: wechatCsvParser,
  alipay_csv: alipayCsvParser,
  bank_csv: bankCsvParser,
};

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function toMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

/**
 * 字节流 → 文本：
 * - ZIP 容器（.xlsx）交给 core 的 parseXlsxToCsv
 * - 纯文本 CSV：UTF-8 严格解码优先，失败自动回退 GB18030（大陆支付宝／银行常见导出编码）
 * - 环境连 GB18030 都不支持时，最终回退非致命 UTF-8，绝不崩溃
 */
export async function decodeStatementBytes(bytes: Uint8Array): Promise<DecodedStatement> {
  if (isXlsxBuffer(bytes)) {
    const text = await parseXlsxToCsv(bytes);
    return { text: stripBom(text), container: "xlsx", encoding: "xlsx" };
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { text: stripBom(text), container: "csv", encoding: "utf-8" };
  } catch {
    try {
      const text = new TextDecoder("gb18030").decode(bytes);
      return { text: stripBom(text), container: "csv", encoding: "gb18030" };
    } catch {
      const text = new TextDecoder("utf-8").decode(bytes);
      return { text: stripBom(text), container: "csv", encoding: "utf-8" };
    }
  }
}

/**
 * 本地解析单个账单文件；任何异常都被收敛为 error 字段，绝不让整个多档批次崩溃。
 */
export async function parseStatementBytes(
  bytes: Uint8Array,
  filename: string,
  override: StatementSourceOverride = "auto",
): Promise<ParsedStatement> {
  const isXlsx = isXlsxBuffer(bytes);
  const container: StatementContainer = isXlsx ? "xlsx" : "csv";

  // JSON 路由：手动指定 json，或自动模式下「.json 扩展名 / 首字符为 { 或 [」
  if (!isXlsx) {
    const utf8 = stripBom(new TextDecoder("utf-8").decode(bytes));
    const firstChar = utf8.trimStart().charAt(0);
    const looksJson =
      override === "json" ||
      (override === "auto" &&
        (filename.toLowerCase().endsWith(".json") || firstChar === "{" || firstChar === "["));
    if (looksJson) {
      const json = parseJsonStatement(utf8, filename);
      return {
        filename,
        detectedSourceType:
          json.drafts.length > 0 ? (json.drafts[0]?.sourceType ?? "manual_web") : null,
        container: "json",
        encoding: "json",
        drafts: json.drafts,
        warnings: json.warnings,
        error: json.error,
        jsonKind: json.kind,
        backupMetadata: json.backupMetadata,
      };
    }
  }

  let decoded: DecodedStatement;
  try {
    decoded = await decodeStatementBytes(bytes);
  } catch (error) {
    return {
      filename,
      detectedSourceType: null,
      container,
      encoding: container === "xlsx" ? "xlsx" : "utf-8",
      drafts: [],
      warnings: [],
      error: `无法读取文件「${filename}」：${toMessage(error, "文件损坏或格式不受支持")}`,
    };
  }

  const text = decoded.text;

  if (text.trim().length === 0) {
    return {
      filename,
      detectedSourceType: null,
      container: decoded.container,
      encoding: decoded.encoding,
      drafts: [],
      warnings: [],
      error: `文件「${filename}」内容为空，未解析出任何账单记录`,
    };
  }

  let parser: ParserPlugin | null = null;
  if (override === "auto") {
    for (const candidate of ORDERED_PARSERS) {
      if (candidate.canParse(text, filename)) {
        parser = candidate;
        break;
      }
    }
  } else if (override !== "json") {
    // JSON 已在函数入口优先路由，此处仅剩三种 CSV 解析器
    parser = PARSER_BY_OVERRIDE[override];
  }

  if (parser === null) {
    return {
      filename,
      detectedSourceType: null,
      container: decoded.container,
      encoding: decoded.encoding,
      drafts: [],
      warnings: [{ reason: "unrecognized_statement_format" }],
      error: `未能识别「${filename}」的账单格式：请确认是微信／支付宝／银行导出的账单，或手动指定来源后重试`,
    };
  }

  let result;
  try {
    result = parser.parse(text, filename);
  } catch (error) {
    return {
      filename,
      detectedSourceType: null,
      container: decoded.container,
      encoding: decoded.encoding,
      drafts: [],
      warnings: [],
      error: `解析「${filename}」失败：${toMessage(error, "解析器异常")}`,
    };
  }

  const drafts = result.drafts;
  const warnings = [...result.warnings];
  // 非空输入却「零草稿且零警告」视为缺陷，必须显式告警（LESSONS.md 零静默回空约定）
  if (drafts.length === 0 && warnings.length === 0) {
    warnings.push({ reason: "header_not_found" });
  }

  return {
    filename,
    detectedSourceType: result.sourceType,
    container: decoded.container,
    encoding: decoded.encoding,
    drafts,
    warnings,
    error: null,
  };
}

/** 按 chunkSize 切分；非法 chunkSize（<= 0 或非整数）抛 RangeError */
export function chunkDrafts<T>(
  items: ReadonlyArray<T>,
  chunkSize: number = MAX_IMPORT_CHUNK_SIZE,
): T[][] {
  if (typeof chunkSize !== "number" || !Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError("chunkSize must be a positive integer");
  }
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += chunkSize) {
    chunks.push(items.slice(start, start + chunkSize));
  }
  return chunks;
}

/** 安全累加多个分片的入账统计 */
export function mergeReconcileStats(list: ReadonlyArray<ReconcileStats>): ReconcileStats {
  const merged: ReconcileStats = {
    totalInput: 0,
    inserted: 0,
    skippedDuplicate: 0,
    merged: 0,
    enrichedMerchants: 0,
    flaggedPendingReview: 0,
  };
  for (const stats of list) {
    merged.totalInput += stats.totalInput;
    merged.inserted += stats.inserted;
    merged.skippedDuplicate += stats.skippedDuplicate;
    merged.merged += stats.merged;
    merged.enrichedMerchants += stats.enrichedMerchants;
    merged.flaggedPendingReview += stats.flaggedPendingReview;
  }
  return merged;
}

export interface PreviewChunk {
  offset: number;
  items: ReadonlyArray<IngestPreviewItem>;
}

/** 把每片相对 index 还原为全局 offset + index，保证预览行与原始草稿 100% 对齐 */
export function reindexPreviewChunks(chunks: ReadonlyArray<PreviewChunk>): IngestPreviewItem[] {
  const out: IngestPreviewItem[] = [];
  for (const chunk of chunks) {
    for (const item of chunk.items) {
      out.push({ ...item, index: chunk.offset + item.index });
    }
  }
  return out;
}

/**
 * 多片预览（> MAX_IMPORT_CHUNK_SIZE）跨片一致性协调器。
 *
 * 服务端按分片独立预检，跨片的同源重复与跨源合并会被误标为 inserted。
 * 此处在浏览器本地用 @ledger/core 的 reconcileIngestDrafts(allDrafts)（单一事实来源）
 * 重算跨片关系，只修正「服务端判定为 inserted」的行；服务端已判定为
 * skipped_duplicate / merged_draft / flagged_pending_review（命中既有账本）的行一律保留。
 * 最终 stats 由最终 items 重新计算，保证 4 张统计卡与明细列表 100% 吻合。
 */
export async function reconcileCrossChunkPreview(
  allDrafts: ReadonlyArray<IngestDraft>,
  chunkedItems: ReadonlyArray<IngestPreviewItem>,
): Promise<IngestPreviewResult> {
  const items = chunkedItems.map((item) => ({ ...item }));

  if (allDrafts.length > MAX_IMPORT_CHUNK_SIZE) {
    const reconciled = await reconcileIngestDrafts(allDrafts as IngestDraft[], {}, []);
    const recordByHash = new Map<string, (typeof reconciled.transactions)[number]>();
    for (const record of reconciled.transactions) {
      recordByHash.set(record.sourceHash, record);
      for (const source of record.mergedSources) {
        if (!recordByHash.has(source.sourceHash)) {
          recordByHash.set(source.sourceHash, record);
        }
      }
    }

    const hashes: string[] = [];
    for (const draft of allDrafts) {
      hashes.push(await computeSourceHash(draft));
    }

    const seen = new Set<string>();
    for (let index = 0; index < allDrafts.length; index += 1) {
      const hash = hashes[index] as string;
      const record = recordByHash.get(hash);
      const serverItem = items[index];
      if (serverItem === undefined) {
        seen.add(hash);
        continue;
      }

      let localAction: IngestPreviewItem["action"] | null = null;
      if (seen.has(hash) || record === undefined) {
        localAction = "skipped_duplicate";
      } else if (record.sourceHash !== hash) {
        localAction = "merged_draft";
      } else if (record.possibleDuplicateIds.length > 0) {
        localAction = "flagged_pending_review";
      }
      seen.add(hash);

      // 服务端已基于既有账本判定过的行不覆盖（避免把「已入账」误改为「新增」）
      if (localAction !== null && serverItem.action === "inserted") {
        serverItem.action = localAction;
        if (record !== undefined) {
          serverItem.finalMerchant = record.merchant;
          serverItem.enrichedFromMerchant = record.enrichedFromMerchant;
          serverItem.possibleDuplicateIds = [...record.possibleDuplicateIds];
        }
      }
    }
  }

  const stats: ReconcileStats = {
    totalInput: items.length,
    inserted: 0,
    skippedDuplicate: 0,
    merged: 0,
    enrichedMerchants: 0,
    flaggedPendingReview: 0,
  };
  for (const item of items) {
    if (item.action === "inserted") {
      stats.inserted += 1;
    } else if (item.action === "skipped_duplicate") {
      stats.skippedDuplicate += 1;
    } else if (item.action === "merged_draft") {
      stats.merged += 1;
      if (item.enrichedFromMerchant !== null && item.enrichedFromMerchant !== "") {
        stats.enrichedMerchants += 1;
      }
    } else if (item.action === "flagged_pending_review") {
      stats.flaggedPendingReview += 1;
    }
  }

  return { stats, items };
}

/** 默认勾选所有非「重复跳过」的行（已知重复项不占写入开销，用户仍可手动调整） */
export function buildDefaultSelectedIndices(items: ReadonlyArray<IngestPreviewItem>): Set<number> {
  const selected = new Set<number>();
  for (const item of items) {
    if (item.action !== "skipped_duplicate") {
      selected.add(item.index);
    }
  }
  return selected;
}
