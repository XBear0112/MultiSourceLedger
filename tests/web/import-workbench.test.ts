import { describe, expect, it } from "vitest";
import type { IngestDraft, IngestPreviewItem, ReconcileStats } from "@ledger/core";
import {
  MAX_IMPORT_CHUNK_SIZE,
  buildDefaultSelectedIndices,
  chunkDrafts,
  decodeStatementBytes,
  mergeReconcileStats,
  parseStatementBytes,
  reconcileCrossChunkPreview,
  reindexPreviewChunks,
} from "../../apps/web/src/lib/import-workbench.ts";

// ---------------------------------------------------------------- 合成夹具（100% 内存生成，严禁读取真实账单）

const encoder = new TextEncoder();

function buildStoredZip(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const out: number[] = [];
  const u16 = (value: number): void => {
    out.push(value & 0xff, (value >>> 8) & 0xff);
  };
  const u32 = (value: number): void => {
    out.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
  };
  const raw = (bytes: Uint8Array): void => {
    for (let i = 0; i < bytes.length; i += 1) {
      out.push(bytes[i] ?? 0);
    }
  };

  const central: number[] = [];
  const cu16 = (value: number): void => {
    central.push(value & 0xff, (value >>> 8) & 0xff);
  };
  const cu32 = (value: number): void => {
    central.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
  };

  let offset = 0;
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const start = out.length;

    u32(0x04034b50);
    u16(20);
    u16(0);
    u16(0); // method = stored
    u16(0);
    u16(0);
    u32(0); // CRC（解析器不校验）
    u32(entry.data.length);
    u32(entry.data.length);
    u16(nameBytes.length);
    u16(0);
    raw(nameBytes);
    raw(entry.data);

    cu32(0x02014b50);
    cu16(20);
    cu16(20);
    cu16(0);
    cu16(0);
    cu16(0);
    cu16(0);
    cu32(0);
    cu32(entry.data.length);
    cu32(entry.data.length);
    cu16(nameBytes.length);
    cu16(0);
    cu16(0);
    cu16(0);
    cu16(0);
    cu32(0);
    cu32(offset);
    for (let i = 0; i < nameBytes.length; i += 1) {
      central.push(nameBytes[i] ?? 0);
    }

    offset += out.length - start;
  }

  const centralOffset = out.length;
  for (let i = 0; i < central.length; i += 1) {
    out.push(central[i] ?? 0);
  }
  u32(0x06054b50);
  u16(0);
  u16(0);
  u16(entries.length);
  u16(entries.length);
  u32(central.length);
  u32(centralOffset);
  u16(0);

  return Uint8Array.from(out);
}

const inlineCell = (ref: string, text: string): string =>
  '<c r="' + ref + '" t="inlineStr"><is><t>' + text + "</t></is></c>";

function rowXml(rowNumber: number, values: string[]): string {
  const cells = values
    .map((value, index) => inlineCell(String.fromCharCode(65 + index) + rowNumber, value))
    .join("");
  return '<row r="' + rowNumber + '">' + cells + "</row>";
}

const WECHAT_HEADERS = [
  "交易时间",
  "交易类型",
  "交易对方",
  "商品",
  "收/支",
  "金额(元)",
  "支付方式",
  "当前状态",
  "交易单号",
  "备注",
];

function buildWechatXlsx(): Uint8Array {
  const sheet =
    '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>' +
    rowXml(1, ["微信支付账单明细"]) +
    rowXml(2, WECHAT_HEADERS) +
    rowXml(3, [
      "2026-11-18 08:15:30",
      "商户消费",
      "示例便利店",
      "拿铁",
      "支出",
      "18.80",
      "零钱",
      "支付成功",
      "420000202611180001",
      "",
    ]) +
    rowXml(4, [
      "2026-11-19 12:00:00",
      "商户消费",
      "示例餐饮店",
      "午餐",
      "支出",
      "35.00",
      "招商银行(1234)",
      "支付成功",
      "420000202611190002",
      "",
    ]) +
    "</sheetData></worksheet>";

  return buildStoredZip([
    { name: "xl/worksheets/sheet1.xml", data: encoder.encode(sheet) },
  ]);
}

const ALIPAY_CSV = [
  "支付宝交易记录明细查询",
  "交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,备注",
  "2026-11-18 09:00:00,餐饮美食,示例餐饮店,午餐,支出,35.00,余额宝,交易成功,2026111800001,",
  "2026-11-19 19:30:00,转账红包,示例好友,红包,收入,88.00,余额,交易成功,2026111900002,",
].join("\n");

const BANK_CSV = [
  "记账日期,时间,对方户名,交易摘要,支出,收入,交易流水号",
  "2026-11-18,10:20:00,示例超市,消费,66.50,,BANK2026111801",
  "2026-11-19,09:05:00,示例公司,代发工资,,5000.00,BANK2026111902",
].join("\n");

/** 反查 GB18030 双字节编码，避免在测试里硬编码易错的中文字节 */
const gbDecoder = new TextDecoder("gb18030");
const GB_REVERSE = (() => {
  const map = new Map<string, number[]>();
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      if (trail === 0x7f) {
        continue;
      }
      const decoded = gbDecoder.decode(Uint8Array.of(lead, trail));
      if (decoded.length === 1 && !map.has(decoded)) {
        map.set(decoded, [lead, trail]);
      }
    }
  }
  return map;
})();

function encodeGb18030(text: string): Uint8Array {
  const out: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) {
      out.push(code);
      continue;
    }
    const bytes = GB_REVERSE.get(char);
    if (!bytes) {
      throw new Error("测试夹具无法编码字符：" + char);
    }
    out.push(bytes[0] ?? 0, bytes[1] ?? 0);
  }
  return Uint8Array.from(out);
}

function makePreviewItem(index: number, action: IngestPreviewItem["action"]): IngestPreviewItem {
  return {
    index,
    sourceHash: "hash_" + index,
    action,
    matchedTransactionId: null,
    enrichedFromMerchant: null,
    finalMerchant: "示例商户",
    suggestedCategoryId: null,
    suggestedTxType: "expense",
    possibleDuplicateIds: [],
  };
}

function makeStats(overrides: Partial<ReconcileStats>): ReconcileStats {
  return {
    totalInput: 0,
    inserted: 0,
    skippedDuplicate: 0,
    merged: 0,
    enrichedMerchants: 0,
    flaggedPendingReview: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------- 编码识别

describe("decodeStatementBytes", () => {
  it("UTF-8（含 BOM）直接解码并剥除 BOM", async () => {
    const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...encoder.encode("交易时间,金额")]);
    const result = await decodeStatementBytes(bytes);
    expect(result.container).toBe("csv");
    expect(result.encoding).toBe("utf-8");
    expect(result.text).toBe("交易时间,金额");
  });

  it("非法 UTF-8 字节自动回退 GB18030 并正确解出中文", async () => {
    const bytes = encodeGb18030(
      "交易时间,交易对方,收/支,金额,交易状态,交易订单号,商品说明",
    );
    const result = await decodeStatementBytes(bytes);
    expect(result.container).toBe("csv");
    expect(result.encoding).toBe("gb18030");
    expect(result.text).toBe(
      "交易时间,交易对方,收/支,金额,交易状态,交易订单号,商品说明",
    );
  });
});

// ---------------------------------------------------------------- 解析路由

describe("parseStatementBytes", () => {
  it("合成 .xlsx（微信样本）自动识别为 wechat_csv", async () => {
    const result = await parseStatementBytes(buildWechatXlsx(), "wechat.xlsx");
    expect(result.error).toBeNull();
    expect(result.container).toBe("xlsx");
    expect(result.encoding).toBe("xlsx");
    expect(result.detectedSourceType).toBe("wechat_csv");
    expect(result.drafts).toHaveLength(2);
    expect(result.drafts[0]?.amountCents).toBe(1880);
    expect(result.drafts[0]?.merchant).toBe("示例便利店");
  });

  it("支付宝 GB18030 CSV 自动识别为 alipay_csv", async () => {
    const result = await parseStatementBytes(encodeGb18030(ALIPAY_CSV), "alipay.csv");
    expect(result.error).toBeNull();
    expect(result.encoding).toBe("gb18030");
    expect(result.detectedSourceType).toBe("alipay_csv");
    expect(result.drafts).toHaveLength(2);
    expect(result.drafts[0]?.amountCents).toBe(3500);
  });

  it("银行 CSV 自动识别为 bank_csv（兜底解析器不抢跑）", async () => {
    const result = await parseStatementBytes(encoder.encode(BANK_CSV), "bank.csv");
    expect(result.error).toBeNull();
    expect(result.detectedSourceType).toBe("bank_csv");
    expect(result.drafts).toHaveLength(2);
    expect(result.drafts[0]?.amountCents).toBe(6650);
    expect(result.drafts[1]?.direction).toBe("in");
  });

  it("手动 override 覆盖自动识别结果", async () => {
    const result = await parseStatementBytes(encoder.encode(ALIPAY_CSV), "alipay.csv", "wechat_csv");
    expect(result.detectedSourceType).toBe("wechat_csv");
    expect(result.drafts).toHaveLength(0);
    expect(result.warnings.some((warning) => warning.reason === "header_not_found")).toBe(true);
  });

  it("非空乱码文件给出警告与错误，绝不静默回空", async () => {
    const result = await parseStatementBytes(
      encoder.encode("这不是任何账单格式的随机文本内容"),
      "junk.txt",
    );
    expect(result.detectedSourceType).toBeNull();
    expect(result.drafts).toHaveLength(0);
    expect(result.warnings).toEqual([{ reason: "unrecognized_statement_format" }]);
    expect(result.error).not.toBeNull();
  });

  it("损坏的 ZIP 不抛未捕获异常", async () => {
    const bytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02, 0x03, 0x04, 0x05]);
    const result = await parseStatementBytes(bytes, "broken.xlsx");
    expect(result.drafts).toHaveLength(0);
    expect(result.error).not.toBeNull();
  });
});

// ---------------------------------------------------------------- 分片与聚合

describe("chunkDrafts", () => {
  const items = (count: number): number[] => Array.from({ length: count }, (_, i) => i);

  it("0 / 500 / 501 / 1200 笔切分正确", () => {
    expect(chunkDrafts(items(0))).toEqual([]);
    expect(chunkDrafts(items(500))).toHaveLength(1);
    expect(chunkDrafts(items(501)).map((chunk) => chunk.length)).toEqual([500, 1]);
    expect(chunkDrafts(items(1200)).map((chunk) => chunk.length)).toEqual([500, 500, 200]);
    expect(MAX_IMPORT_CHUNK_SIZE).toBe(500);
  });

  it("非法 chunkSize 抛 RangeError", () => {
    expect(() => chunkDrafts(items(10), 0)).toThrow(RangeError);
    expect(() => chunkDrafts(items(10), -5)).toThrow(RangeError);
    expect(() => chunkDrafts(items(10), 1.5)).toThrow(RangeError);
  });
});

describe("mergeReconcileStats", () => {
  it("安全累加各分片统计", () => {
    const merged = mergeReconcileStats([
      makeStats({ totalInput: 500, inserted: 400, skippedDuplicate: 50, merged: 30, enrichedMerchants: 12, flaggedPendingReview: 20 }),
      makeStats({ totalInput: 200, inserted: 150, skippedDuplicate: 20, merged: 20, enrichedMerchants: 8, flaggedPendingReview: 10 }),
    ]);
    expect(merged).toEqual({
      totalInput: 700,
      inserted: 550,
      skippedDuplicate: 70,
      merged: 50,
      enrichedMerchants: 20,
      flaggedPendingReview: 30,
    });
  });

  it("空数组回全零", () => {
    expect(mergeReconcileStats([])).toEqual(makeStats({}));
  });
});

describe("reindexPreviewChunks", () => {
  it("跨片 index 还原为全局索引", () => {
    const items = reindexPreviewChunks([
      { offset: 0, items: [makePreviewItem(0, "inserted"), makePreviewItem(1, "merged_draft")] },
      { offset: 500, items: [makePreviewItem(0, "skipped_duplicate")] },
    ]);
    expect(items.map((item) => item.index)).toEqual([0, 1, 500]);
  });
});

describe("reconcileCrossChunkPreview", () => {
  function makeDraft(index: number, overrides: Partial<IngestDraft> = {}): IngestDraft {
    const day = String((index % 20) + 1).padStart(2, "0");
    const minute = String(index % 60).padStart(2, "0");
    return {
      sourceType: "wechat_csv",
      sourceRef: `ref_${index}`,
      occurredAt: `2026-11-${day}T10:${minute}:00.000Z`,
      // 金额唯一：确保除刻意构造的重复／跨源对外，其余草稿互不配对
      amountCents: 1000 + index,
      currency: "CNY",
      direction: "out",
      txType: "expense",
      merchant: `商户${index}`,
      ...overrides,
    };
  }

  it("跨片（>500 笔）同源重复与跨源合并被精准修正，stats 与 items 100% 吻合", async () => {
    const drafts: IngestDraft[] = Array.from({ length: 505 }, (_, index) => makeDraft(index));

    // index 501 与 index 0 完全同源（同一笔账单重复出现在第二片）
    drafts[501] = { ...(drafts[0] as IngestDraft) };
    // index 1 为银行泛型网关商户；index 502 为微信真实商户的同一笔消费（跨源）
    drafts[1] = {
      ...(drafts[1] as IngestDraft),
      sourceType: "bank_csv",
      merchant: "财付通-示例便利店",
    };
    drafts[502] = {
      ...(drafts[1] as IngestDraft),
      sourceType: "wechat_csv",
      merchant: "示例便利店",
    };

    // 模拟服务端两片独立预检：全部回 inserted（跨片关系被漏判）
    const chunked = drafts.map((_, index) => makePreviewItem(index, "inserted"));

    const result = await reconcileCrossChunkPreview(drafts, chunked);

    expect(result.items).toHaveLength(505);
    expect(result.items[501]?.action).toBe("skipped_duplicate");
    expect(result.items[502]?.action).toBe("merged_draft");
    expect(result.items[502]?.enrichedFromMerchant).toBe("财付通-示例便利店");

    const count = (action: IngestPreviewItem["action"]): number =>
      result.items.filter((item) => item.action === action).length;

    expect(result.stats.totalInput).toBe(505);
    expect(result.stats.inserted).toBe(count("inserted"));
    expect(result.stats.skippedDuplicate).toBe(count("skipped_duplicate"));
    expect(result.stats.merged).toBe(count("merged_draft"));
    expect(result.stats.flaggedPendingReview).toBe(count("flagged_pending_review"));
    expect(
      result.stats.inserted +
        result.stats.skippedDuplicate +
        result.stats.merged +
        result.stats.flaggedPendingReview,
    ).toBe(505);
  });

  it("单片（<=500 笔）不改动服务端判定，stats 仍与 items 一致", async () => {
    const drafts = Array.from({ length: 3 }, (_, index) => makeDraft(index));
    const chunked = [
      makePreviewItem(0, "inserted"),
      makePreviewItem(1, "skipped_duplicate"),
      makePreviewItem(2, "inserted"),
    ];
    const result = await reconcileCrossChunkPreview(drafts, chunked);
    expect(result.items.map((item) => item.action)).toEqual([
      "inserted",
      "skipped_duplicate",
      "inserted",
    ]);
    expect(result.stats.totalInput).toBe(3);
    expect(result.stats.inserted).toBe(2);
    expect(result.stats.skippedDuplicate).toBe(1);
  });
});

describe("buildDefaultSelectedIndices", () => {
  it("默认跳过已知重复项", () => {
    const selected = buildDefaultSelectedIndices([
      makePreviewItem(0, "inserted"),
      makePreviewItem(1, "skipped_duplicate"),
      makePreviewItem(2, "merged_draft"),
      makePreviewItem(3, "flagged_pending_review"),
    ]);
    expect([...selected].sort((a, b) => a - b)).toEqual([0, 2, 3]);
  });
});
