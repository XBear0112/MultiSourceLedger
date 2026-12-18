# ParserPlugin 开发指南

`MultiSourceLedger` 通过纯 TypeScript 插件接口 `ParserPlugin` 将「各平台账单解析」与「入账、去重、分类、存储、UI」彻底解耦。所有解析器均位于零平台依赖的 `packages/core/src/parsers/` 目录，**一次编写，同时运行于浏览器导入工作台、Cloudflare Workers 与本机 Node SQLite 服务**。

---

## 1. 核心契约（单一事实来源）

接口定义位于 [packages/core/src/ports/parser.ts](../packages/core/src/ports/parser.ts)：

```ts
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

export interface ParserPlugin {
  readonly id: string;
  readonly name: string;
  readonly sourceType: SourceType;
  /** 快速探测当前文本是否属于该平台格式 */
  canParse(input: string, filename?: string): boolean;
  /** 将原始文本解析为标准入账草稿列表与可观测警告 */
  parse(input: string, filename?: string): ParseResult;
}
```

### `IngestDraft` 关键字段约束（[transaction.ts](../packages/core/src/domain/transaction.ts)）

| 字段 | 类型 | 必填 | 约束说明 |
| --- | --- | --- | --- |
| `sourceType` | `SourceType` | 是 | 来源标识（如 `wechat_csv`、`alipay_csv`、`bank_csv`、`bank_email`） |
| `sourceRef` | `string` | 否 | 平台官方交易单号或流水号；有值时第一层幂等优先基于 `sourceType + sourceRef` |
| `occurredAt` | `string` | 是 | 带时区偏移的 ISO-8601 时间戳（如 `2026-12-18T12:30:00+08:00`），可用 `normalizeCsvDateTime` 标准化 |
| `amountCents` | `number` | 是 | **正整型分**（例如 ¥35.50 → `3550`），严禁传浮点数或负数；统一通过 `safeParseAmountToCents` 转换 |
| `currency` | `string` | 是 | 3 字母大写币种代码（默认 `"CNY"`） |
| `direction` | `"out" \| "in"` | 是 | 资金流向：流出为 `"out"`，流入为 `"in"` |
| `txType` | `"expense" \| "income" \| "transfer" \| "refund"` | 是 | 统计语义；内部转账与信用卡还款必须标为 `"transfer"` 以便报表排除 |
| `merchant` | `string` | 是 | 清洗后的商户／交易对方名（排除 `"/"` 等占位符） |
| `accountHint` | `string` | 否 | 支付渠道或卡号尾号提示（如 `"招商银行信用卡(1234)"`） |
| `categoryHint` | `string` | 否 | 平台自带交易分类线索 |
| `rawPayload` | `string` | 否 | 脱敏或原始行快照，供「待确认收件匣」追溯核对 |

---

## 2. 现有解析器与公共工具复用

在动笔写新解析器之前，请优先复用 `packages/core/src/parsers/` 内已有的零依赖工具：

| 模块 | 用途 |
| --- | --- |
| [csv-utils.ts](../packages/core/src/parsers/csv-utils.ts) | `parseCsvRows`（支持引号与逗号转义）、`findHeaderRowIndex`、`createColumnResolver`（多别名表头匹配）、`normalizeCsvDateTime`（兼容标准日期与 Excel 1900 序列日期）、`safeParseAmountToCents` |
| [xlsx-utils.ts](../packages/core/src/parsers/xlsx-utils.ts) | `isXlsxBuffer`、`parseXlsxToCsv`（零依赖 ZIP + `DecompressionStream("deflate-raw")` + XML 稀疏单元格解码，浏览器/Workers/Node 全端可用） |
| [mime-utils.ts](../packages/core/src/parsers/mime-utils.ts) | `parseMimeEmail`、`extractHtmlTables`、`stripHtmlToText`（零依赖 `quoted-printable` / `base64` / `gb18030` / `utf-8` 邮件解码） |
| [wechat-csv.ts](../packages/core/src/parsers/wechat-csv.ts) | 微信支付账单（CSV 与经 `parseXlsxToCsv` 转出的 `.xlsx` 共用） |
| [alipay-csv.ts](../packages/core/src/parsers/alipay-csv.ts) | 支付宝账单 CSV（兼容新旧表头与 GB18030 编码） |
| [bank-csv.ts](../packages/core/src/parsers/bank-csv.ts) | 通用大陆银行 CSV 兜底解析器 |
| [bank-email.ts](../packages/core/src/parsers/bank-email.ts) | 招行信用卡电子账单邮件解析＋通用表格兜底 |

---

## 3. 五条不可妥协的开发红线（源自 `LESSONS.md`）

1. **零平台绑定**：`packages/core/src/**` 严禁导入任何 `node:*`、`window`、`document` 或 Cloudflare Workers 专属 API（跨端加密/解码统一使用 Web Standard `crypto.subtle`、`TextDecoder`、`DecompressionStream`）。
2. **兜底解析器必须先让位给专属插件**：任何通用/兜底型解析器的 `canParse()`，必须先调用所有专属平台解析器的 `canParse()`，命中专属格式即返回 `false`，防止共享列名（如「交易时间」「金额」）抢单。
3. **显式收支字段优先于语义关键词**：平台明确给出 `收/支 = 支出` 时，即便交易状态包含「已退款 / 退款成功」，也不得将原始支出行翻转为 `direction: "in", txType: "refund"`（退款本身在账单中另有独立流入行）。
4. **非空输入找不到表头绝不可静默回空**：若输入非空但 `findHeaderRowIndex(...) < 0`，必须在 `warnings` 中发出明确警告（例如 `{ reason: "header_not_found" }`）；「非空输入 → 0 草稿且 0 警告」视为缺陷。
5. **金额全程整型分 + 100% 脱敏夹具**：金额只能用 `safeParseAmountToCents` / `parseAmountToCents` 解析为整型分；单元测试与夹具中严禁出现真实个人订单号、姓名、手机号、邮箱或完整卡号。

---

## 4. 从零新增一个平台解析器（步进示例）

以新增一个「某银行专版 CSV 解析器（`demoBankCsvParser`）」为例：

### 第一步：在 `packages/core/src/parsers/` 新建实现文件

```ts
// packages/core/src/parsers/demo-bank-csv.ts
import type { IngestDraft } from "../domain/transaction.ts";
import type { ParseResult, ParseWarning, ParserPlugin } from "../ports/parser.ts";
import {
  createColumnResolver,
  findHeaderRowIndex,
  normalizeCsvDateTime,
  parseCsvRows,
  readCell,
  safeParseAmountToCents,
} from "./csv-utils.ts";

const REQUIRED_HEADERS = ["记账日期", "交易摘要", "支出金额|收入金额", "流水号"];

export const demoBankCsvParser: ParserPlugin = {
  id: "demo_bank_csv",
  name: "示例银行专版 CSV",
  sourceType: "bank_csv",

  canParse(input: string): boolean {
    if (input.includes("示例银行个人账户交易明细")) {
      return true;
    }
    return findHeaderRowIndex(parseCsvRows(input), REQUIRED_HEADERS) >= 0;
  },

  parse(input: string): ParseResult {
    const warnings: ParseWarning[] = [];
    const drafts: IngestDraft[] = [];
    const rows = parseCsvRows(input);

    if (rows.length === 0) {
      return { pluginId: this.id, sourceType: this.sourceType, drafts, warnings };
    }

    const headerIndex = findHeaderRowIndex(rows, REQUIRED_HEADERS);
    if (headerIndex < 0) {
      warnings.push({ reason: "header_not_found" });
      return { pluginId: this.id, sourceType: this.sourceType, drafts, warnings };
    }

    const headerRow = rows[headerIndex];
    if (!headerRow) {
      warnings.push({ reason: "header_not_found" });
      return { pluginId: this.id, sourceType: this.sourceType, drafts, warnings };
    }

    const col = createColumnResolver(headerRow.cells);
    const dateIdx = col(["记账日期"]);
    const summaryIdx = col(["交易摘要"]);
    const outIdx = col(["支出金额"]);
    const inIdx = col(["收入金额"]);
    const refIdx = col(["流水号"]);

    for (let i = headerIndex + 1; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || row.cells.every((c) => c.trim() === "")) {
        continue;
      }
      const occurredAt = normalizeCsvDateTime(readCell(row, dateIdx));
      if (!occurredAt) {
        warnings.push({ line: row.lineNumber, reason: "invalid_datetime" });
        continue;
      }

      const outCents = safeParseAmountToCents(readCell(row, outIdx));
      const inCents = safeParseAmountToCents(readCell(row, inIdx));
      const direction = outCents ? "out" : inCents ? "in" : null;
      const amountCents = outCents ?? inCents;
      if (!direction || !amountCents) {
        warnings.push({ line: row.lineNumber, reason: "invalid_amount" });
        continue;
      }

      const merchant = readCell(row, summaryIdx) || "未知商户";
      const sourceRef = readCell(row, refIdx) || undefined;

      drafts.push({
        sourceType: this.sourceType,
        sourceRef,
        occurredAt,
        amountCents,
        currency: "CNY",
        direction,
        txType: direction === "out" ? "expense" : "income",
        merchant,
        rawPayload: row.rawLine,
      });
    }

    return { pluginId: this.id, sourceType: this.sourceType, drafts, warnings };
  },
};
```

### 第二步：导出与注册

1. **核心包导出**：在 [packages/core/src/index.ts](../packages/core/src/index.ts) 添加 `export * from "./parsers/demo-bank-csv.ts";`。
2. **兜底解析器排重**：在 [packages/core/src/parsers/bank-csv.ts](../packages/core/src/parsers/bank-csv.ts) 的 `canParse()` 中前置排除 `demoBankCsvParser.canParse(input)`。
3. **浏览器导入工作台接入（CSV / XLSX）**：在 [apps/web/src/lib/import-workbench.ts](../apps/web/src/lib/import-workbench.ts) 中同步更新两处注册表：
   - `ORDERED_PARSERS`：将专属解析器排在兜底 `bankCsvParser` 之前（`wechatCsvParser` → `alipayCsvParser` → 新专属解析器 → `bankCsvParser`）；
   - `PARSER_BY_OVERRIDE`（及 `StatementSourceOverride` / `SOURCE_OVERRIDE_LABELS`）：若允许用户在界面下拉手动指定该来源，在此添加映射。
4. **银行电子账单邮件解析器接入（Email Routing）**：
   - 核心解析与银行模板分派位于 [packages/core/src/parsers/bank-email.ts](../packages/core/src/parsers/bank-email.ts)（`parseBankEmail` / `bankEmailParser`）；新增特定银行电子账单格式时，在此添加专属银行识别与表格提取分支，并保留通用表格兜底在最后；
   - Cloudflare Email Routing 运行时入口位于 [apps/api/src/email/handler.ts](../apps/api/src/email/handler.ts)（`handleEmailMessage`），负责发件人/收件人 fail-closed 白名单与体积校验后调用 `parseBankEmail` 并交由 `ingestDraftsWithRepository` 落库。
5. **若需新增 `SourceType`**：
   - 同步更新 [packages/core/src/domain/transaction.ts](../packages/core/src/domain/transaction.ts) 的 `SourceType` 联合类型；
   - 同步更新 [apps/api/src/routes/shared.ts](../apps/api/src/routes/shared.ts) 的 `ALLOWED_SOURCE_TYPES`；
   - 同步更新 [packages/core/src/ingestion/reconciler.ts](../packages/core/src/ingestion/reconciler.ts) 的来源可信度优先级（官方 CSV/邮件高优先级，即时 OCR/短信低优先级）。

### 第三步：编写脱敏接缝测试（必做）

在 `tests/core/` 中补充至少 4 类用例（参考 [tests/core/parsers.test.ts](../tests/core/parsers.test.ts) 与 [tests/core/bank-email.test.ts](../tests/core/bank-email.test.ts)）：

1. **正常解析**：支出、收入、退款、内部转账／信用卡还款的 `amountCents`、`direction`、`txType`、`occurredAt`、`sourceRef` 精确断言（手工演算独立预期值）。
2. **路由互斥回归**：`demoBankCsvParser.canParse(sample)` 为 `true`，且兜底 `bankCsvParser.canParse(sample)` 与其他专属解析器均返回 `false`。
3. **异常与边界**：非空无表头必出 `header_not_found` 警告；坏金额／坏时间跳过并记入 `warnings` 而不崩溃。
4. **全量门禁验证**：运行 `npm run check`，确保 `core` / `api` / `web` / `local-server` 类型检查、全部测试与构建全绿。
