import type { IngestDraft, SourceType } from "../domain/transaction.ts";

export interface ParseWarning {
  line?: number;
  reason: string;
  rawSnippet?: string;
}

export interface ParseResult {
  pluginId: string;
  sourceType: SourceType;
  drafts: IngestDraft[];
  warnings: ParseWarning[];
}

/**
 * 解析器插件统一接口：
 * 保持纯函数设计，可在浏览器预览工作台与 Workers 后端共同复用。
 */
export interface ParserPlugin {
  readonly id: string;
  readonly name: string;
  readonly sourceType: SourceType;
  /** 快速探测当前文本或表格是否属于该平台格式 */
  canParse(input: string, filename?: string): boolean;
  /** 将原始文本解析为标准入账草稿列表 */
  parse(input: string, filename?: string): ParseResult;
}
