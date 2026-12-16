import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { isXlsxBuffer, parseXlsxToCsv, wechatCsvParser } from "../../packages/core/src/index.ts";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = (CRC_TABLE[(crc ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writer() {
  const out: number[] = [];
  return {
    u16(value: number): void {
      out.push(value & 0xff, (value >>> 8) & 0xff);
    },
    u32(value: number): void {
      out.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
    },
    raw(bytes: Uint8Array): void {
      for (let i = 0; i < bytes.length; i += 1) {
        out.push(bytes[i] ?? 0);
      }
    },
    done(): Uint8Array {
      return Uint8Array.from(out);
    },
  };
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

interface ZipInput {
  name: string;
  data: Uint8Array;
  method: number;
}

function buildZip(entries: ZipInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const compressed =
      entry.method === 8 ? new Uint8Array(deflateRawSync(entry.data)) : entry.data;
    const crc = crc32(entry.data);

    const lfh = writer();
    lfh.u32(0x04034b50);
    lfh.u16(20);
    lfh.u16(0);
    lfh.u16(entry.method);
    lfh.u16(0);
    lfh.u16(0);
    lfh.u32(crc);
    lfh.u32(compressed.length);
    lfh.u32(entry.data.length);
    lfh.u16(nameBytes.length);
    lfh.u16(0);
    lfh.raw(nameBytes);
    lfh.raw(compressed);
    const lfhBytes = lfh.done();
    localParts.push(lfhBytes);

    const cd = writer();
    cd.u32(0x02014b50);
    cd.u16(20);
    cd.u16(20);
    cd.u16(0);
    cd.u16(entry.method);
    cd.u16(0);
    cd.u16(0);
    cd.u32(crc);
    cd.u32(compressed.length);
    cd.u32(entry.data.length);
    cd.u16(nameBytes.length);
    cd.u16(0);
    cd.u16(0);
    cd.u16(0);
    cd.u16(0);
    cd.u32(0);
    cd.u32(offset);
    cd.raw(nameBytes);
    centralParts.push(cd.done());

    offset += lfhBytes.length;
  }

  const localBytes = concat(localParts);
  const centralBytes = concat(centralParts);
  const eocd = writer();
  eocd.u32(0x06054b50);
  eocd.u16(0);
  eocd.u16(0);
  eocd.u16(entries.length);
  eocd.u16(entries.length);
  eocd.u32(centralBytes.length);
  eocd.u32(localBytes.length);
  eocd.u16(0);

  return concat([localBytes, centralBytes, eocd.done()]);
}

const encoder = new TextEncoder();
const xml = (text: string): Uint8Array => encoder.encode(text);

const inline = (ref: string, text: string): string =>
  '<c r="' + ref + '" t="inlineStr"><is><t>' + text + "</t></is></c>";
const sharedCell = (ref: string, index: number): string =>
  '<c r="' + ref + '" t="s"><v>' + index + "</v></c>";
const numeric = (ref: string, value: string): string => '<c r="' + ref + '"><v>' + value + "</v></c>";
const emptyCell = (ref: string): string => '<c r="' + ref + '"/>';

const SHARED_VALUES = ["微信支付账单明细", "H&amp;M &lt;示例&gt;", "示例便利店"];

const SHARED_XML =
  '<?xml version="1.0" encoding="UTF-8"?><sst count="3" uniqueCount="3">' +
  SHARED_VALUES.map((value) => "<si><t>" + value + "</t></si>").join("") +
  "</sst>";

const WORKBOOK_XML =
  '<?xml version="1.0" encoding="UTF-8"?><workbook><sheets><sheet name="账单明细" sheetId="1" r:id="rId1"/></sheets></workbook>';

const RELS_XML =
  '<?xml version="1.0" encoding="UTF-8"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>';

function buildSheetXml(): string {
  const rows: string[] = [];

  // 15 行前言
  const preamble: string[] = [];
  preamble.push('<row r="1">' + sharedCell("A1", 0) + "</row>");
  for (let i = 2; i <= 14; i += 1) {
    preamble.push('<row r="' + i + '">' + inline("A" + i, "说明：合成脱敏样本第 " + i + " 行") + "</row>");
  }
  preamble.push('<row r="15">' + inline("A15", "A&amp;B &#65;&#x42;") + "</row>");
  rows.push(...preamble);

  // 表头
  const headers = [
    "交易时间",
    "交易类型",
    "交易对方",
    "商品",
    "收/支",
    "金额(元)",
    "支付方式",
    "当前状态",
    "交易单号",
    "商户单号",
    "备注",
  ];
  const headerCells = headers
    .map((title, index) => inline(String.fromCharCode(65 + index) + "16", title))
    .join("");
  rows.push('<row r="16">' + headerCells + "</row>");

  // 资料列 1：Excel 序列号日期 + 共享字符串商户 + 双重转义备注 + 自闭合空单元格
  rows.push(
    '<row r="17">' +
      numeric("A17", "46369.547534722224") +
      inline("B17", "商户消费") +
      sharedCell("C17", 1) +
      inline("D17", "拿铁") +
      inline("E17", "支出") +
      numeric("F17", "18.80") +
      inline("G17", "招商银行(1234)") +
      inline("H17", "支付成功") +
      inline("I17", "420000202611180001") +
      emptyCell("J17") +
      inline("K17", "&amp;lt;") +
      "</row>",
  );

  // 资料列 2：稀疏跳栏（B、D 缺漏）必须补空字串
  rows.push(
    '<row r="18">' +
      numeric("A18", "46370.5") +
      sharedCell("C18", 2) +
      inline("E18", "支出") +
      numeric("F18", "9.90") +
      inline("H18", "支付成功") +
      inline("I18", "420000202611180002") +
      "</row>",
  );

  return '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>' + rows.join("") + "</sheetData></worksheet>";
}

function buildSyntheticWechatXlsx(): Uint8Array {
  return buildZip([
    { name: "[Content_Types].xml", data: xml('<?xml version="1.0"?><Types/>'), method: 8 },
    { name: "xl/workbook.xml", data: xml(WORKBOOK_XML), method: 8 },
    { name: "xl/_rels/workbook.xml.rels", data: xml(RELS_XML), method: 8 },
    { name: "xl/sharedStrings.xml", data: xml(SHARED_XML), method: 8 },
    { name: "xl/worksheets/sheet1.xml", data: xml(buildSheetXml()), method: 0 },
  ]);
}

describe("isXlsxBuffer", () => {
  it("区分 ZIP 容器与纯文本 CSV", () => {
    expect(isXlsxBuffer(buildSyntheticWechatXlsx())).toBe(true);
    expect(isXlsxBuffer(encoder.encode("交易时间,金额\n2026-11-18,18.80"))).toBe(false);
    expect(isXlsxBuffer(new Uint8Array([0x50, 0x4b]))).toBe(false);
  });
});

describe("parseXlsxToCsv", () => {
  it("合成微信 .xlsx 解析出 CSV 并保留稀疏空栏", async () => {
    const csv = await parseXlsxToCsv(buildSyntheticWechatXlsx());
    expect(csv).toContain("微信支付账单明细");
    expect(csv).toContain("A&B AB");
    expect(csv).toContain("H&M <示例>");
    expect(csv).toContain("&lt;");
    const lines = csv.split("\n");
    expect(lines[15]).toContain("交易时间,交易类型,交易对方");
    expect(lines[17]?.split(",")[1]).toBe("");
    expect(lines[17]?.split(",")[3]).toBe("");
  });

  it("经 wechatCsvParser 精准还原序列号日期、商户与金额", async () => {
    const csv = await parseXlsxToCsv(buildSyntheticWechatXlsx());
    const result = wechatCsvParser.parse(csv);
    expect(result.drafts).toHaveLength(2);

    const first = result.drafts[0];
    expect(first?.occurredAt).toBe("2026-12-13T13:08:27+08:00");
    expect(first?.merchant).toBe("H&M <示例>");
    expect(first?.amountCents).toBe(1880);
    expect(first?.sourceRef).toBe("420000202611180001");
    expect(first?.direction).toBe("out");
    expect(first?.txType).toBe("expense");
    expect(first?.note).toBe("&lt;");

    const second = result.drafts[1];
    expect(second?.occurredAt).toBe("2026-12-14T12:00:00+08:00");
    expect(second?.merchant).toBe("示例便利店");
    expect(second?.amountCents).toBe(990);
    expect(second?.sourceRef).toBe("420000202611180002");
  });

  it("非法或截断 ZIP 抛出明确 Error", async () => {
    await expect(parseXlsxToCsv(encoder.encode("这不是 xlsx"))).rejects.toThrow(/missing ZIP signature/);
    await expect(parseXlsxToCsv(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).rejects.toThrow(
      /end-of-central-directory/,
    );
    const full = buildSyntheticWechatXlsx();
    await expect(parseXlsxToCsv(full.slice(0, full.length - 12))).rejects.toThrow(
      /end-of-central-directory/,
    );
  });
});
