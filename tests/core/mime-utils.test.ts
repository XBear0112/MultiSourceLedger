import { describe, expect, it } from "vitest";
import {
  decodeBase64ToBytes,
  decodeHtmlEntities,
  decodeQuotedPrintableToBytes,
  decodeRfc2047Header,
  extractHtmlTableRows,
  extractHtmlTables,
  parseMimeEmail,
  stripHtmlToText,
} from "../../packages/core/src/index.ts";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function toQuotedPrintable(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    if (byte === 0x3d || byte < 0x20 || byte > 0x7e) {
      out += "=" + byte.toString(16).toUpperCase().padStart(2, "0");
    } else {
      out += String.fromCharCode(byte);
    }
  }
  return out;
}

// 预期值必须是独立字面量，禁止复用被测实现内部的解码/时间 API 生成
const GB_BYTES = Uint8Array.from([0xd5, 0xd0, 0xc9, 0xcc, 0xd2, 0xf8, 0xd0, 0xd0]);

describe("mime-utils 入参校验", () => {
  it("非 string / Uint8Array 抛 TypeError", () => {
    expect(() => parseMimeEmail(null as unknown as string)).toThrow(TypeError);
    expect(() => parseMimeEmail(42 as unknown as string)).toThrow(TypeError);
  });

  it("空输入安全返回", () => {
    const parsed = parseMimeEmail("");
    expect(parsed.headers).toEqual({});
    expect(parsed.textBody).toBe("");
    expect(parsed.htmlBody).toBe("");
    expect(parsed.date).toBeNull();
    expect(parsed.parts).toHaveLength(0);
  });
});

describe("RFC 2047 编码字解码", () => {
  it("UTF-8 Base64 编码字", () => {
    expect(decodeRfc2047Header(`=?utf-8?B?${toBase64(enc("招商银行"))}?=`)).toBe("招商银行");
  });

  it("GB18030 Base64 编码字", () => {
    expect(decodeRfc2047Header(`=?gb2312?B?${toBase64(GB_BYTES)}?=`)).toBe("招商银行");
  });

  it("Quoted-Printable 编码字与 _ 转空格", () => {
    expect(decodeRfc2047Header(`=?utf-8?Q?${toQuotedPrintable(enc("账单"))}?=`)).toBe("账单");
    expect(decodeRfc2047Header("=?utf-8?Q?hello_world?=")).toBe("hello world");
  });

  it("相邻编码字之间的空白折叠", () => {
    const header = `=?utf-8?B?${toBase64(enc("招商"))}?=   =?utf-8?B?${toBase64(enc("银行"))}?=`;
    expect(decodeRfc2047Header(header)).toBe("招商银行");
  });

  it("普通文本原样返回", () => {
    expect(decodeRfc2047Header("plain subject")).toBe("plain subject");
  });
});

describe("Base64 / quoted-printable 字节解码", () => {
  it("忽略换行空白并兼容无填充尾缀", () => {
    const bytes = decodeBase64ToBytes(toBase64(enc("AB")) + "\r\n");
    expect(new TextDecoder().decode(bytes)).toBe("AB");
  });

  it("UTF-8 多字节中文不乱码（含软换行）", () => {
    const bytes = enc("招商银行电子账单");
    const qp = toQuotedPrintable(bytes.slice(0, 6)) + "=\r\n" + toQuotedPrintable(bytes.slice(6));
    expect(new TextDecoder().decode(decodeQuotedPrintableToBytes(qp))).toBe("招商银行电子账单");
  });

  it("GB18030 多字节中文不乱码", () => {
    expect(decodeQuotedPrintableToBytes(toQuotedPrintable(GB_BYTES))).toEqual(GB_BYTES);
  });
});

describe("multipart 解析", () => {
  const raw = [
    "From: sender@example-bank.test",
    "Subject: =?utf-8?B?" + toBase64(enc("测试账单")) + "?=",
    "Date: Wed, 31 Dec 2026 10:00:00 +0800",
    "Message-ID: <m1@example-bank.test>",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="OUTER"',
    "",
    "--OUTER",
    'Content-Type: multipart/alternative; boundary="INNER"',
    "",
    "--INNER",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    toQuotedPrintable(enc("纯文本正文")),
    "",
    "--INNER",
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    toBase64(enc("<p>HTML 正文</p>")),
    "",
    "--INNER--",
    "--OUTER",
    'Content-Type: text/plain; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"',
    "Content-Transfer-Encoding: base64",
    "",
    toBase64(enc("附件内容")),
    "--OUTER--",
    "",
  ].join("\r\n");

  it("聚合 textBody / htmlBody 并忽略 attachment", () => {
    const parsed = parseMimeEmail(raw);
    expect(parsed.subject).toBe("测试账单");
    expect(parsed.messageId).toBe("<m1@example-bank.test>");
    // 2026-12-31 10:00:00 +0800 == 2026-12-31T02:00:00.000Z（独立字面量预期）
    expect(parsed.date).toBe("2026-12-31T02:00:00.000Z");
    expect(parsed.textBody).toContain("纯文本正文");
    expect(parsed.htmlBody).toContain("HTML 正文");
    expect(parsed.textBody).not.toContain("附件内容");
    expect(parsed.parts.some((part) => part.disposition === "attachment")).toBe(true);
  });

  it("Header 折行展开且键名小写", () => {
    const parsed = parseMimeEmail("Subject: line1\r\n  line2\r\n\r\nbody");
    expect(parsed.headers.subject).toBe("line1 line2");
    expect(parsed.textBody).toBe("body");
  });

  it("无 header 的纯文本整体作为正文", () => {
    const parsed = parseMimeEmail("just text");
    expect(parsed.headers).toEqual({});
    expect(parsed.textBody).toBe("just text");
  });
});

describe("HTML 工具", () => {
  it("嵌套布局表格只提取叶子行", () => {
    const html = `
      <table><tr><td>
        <table><tr><td>外层标题</td></tr>
          <tr><td>
            <table>
              <tr><th>交易日</th><th>交易摘要</th><th>人民币金额</th></tr>
              <tr><td>12/15</td><td>示例商户&amp;咖啡</td><td>&yen;128.50</td></tr>
            </table>
          </td></tr>
        </table>
      </td></tr></table>`;
    const rows = extractHtmlTableRows(html);
    expect(rows).toContainEqual(["交易日", "交易摘要", "人民币金额"]);
    expect(rows).toContainEqual(["12/15", "示例商户&咖啡", "¥128.50"]);
    expect(rows.some((row) => row.some((cell) => cell.includes("外层标题")))).toBe(true);
  });

  it("script / style 区块被剥离", () => {
    const rows = extractHtmlTableRows("<script><tr><td>bad</td></tr></script><table><tr><td>ok</td></tr></table>");
    expect(rows).toEqual([["ok"]]);
  });

  it("实体解码（含数值实体与超范围保护）", () => {
    expect(decodeHtmlEntities("a&amp;b&lt;c&gt;d&quot;e&#39;f&nbsp;g&yen;h&times;i&#x41;&#x110000;")).toBe(
      "a&b<c>d\"e'f g¥h×iA&#x110000;",
    );
  });

  it("stripHtmlToText 换行与制表符", () => {
    expect(stripHtmlToText("<p>a</p><table><tr><td>1</td><td>2</td></tr></table>")).toBe("a\n1\t2");
  });
});

describe("回归 Round 2：iso-8859-1 与叶子表分组", () => {
  it("iso-8859-1 字节 0xA5 / 0xE9 不被误当 utf-8", () => {
    const expected = String.fromCharCode(0xa5, 0xe9);
    expect(decodeRfc2047Header("=?iso-8859-1?Q?=A5=E9?=")).toBe(expected);
    const parsed = parseMimeEmail(
      ["From: a@example.test", "Content-Type: text/plain; charset=iso-8859-1", "", expected].join("\r\n"),
    );
    expect(parsed.textBody).toBe(expected);
  });

  it("extractHtmlTables 按叶子表分组，跳过布局容器表", () => {
    const html =
      "<table><tr><td><table>" +
      "<tr><th>交易日</th><th>交易摘要</th><th>人民币金额</th></tr>" +
      "<tr><td>12/15</td><td>示例商户</td><td>10.00</td></tr>" +
      "</table></td></tr></table>" +
      "<table><tr><td>客服热线</td><td>400-000-0000</td></tr></table>";
    const tables = extractHtmlTables(html);
    expect(tables).toHaveLength(2);
    expect(tables[0]?.[0]).toEqual(["交易日", "交易摘要", "人民币金额"]);
    expect(tables[1]?.[0]).toEqual(["客服热线", "400-000-0000"]);
    expect(extractHtmlTableRows(html).length).toBe(3);
  });
});
