import { describe, expect, it } from "vitest";
import {
  bankEmailParser,
  computeSourceHash,
  parseBankEmail,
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

const CMB_HTML = `
<html><body>
<table><tr><td>
  <table>
    <tr><td>招商银行信用卡电子账单</td></tr>
    <tr><td>
      <table>
        <tr><th>交易日</th><th>记账日</th><th>交易摘要</th><th>人民币金额</th><th>卡号末四位</th></tr>
        <tr><td>12/15</td><td>12/16</td><td>示例咖啡店</td><td>128.50</td><td>1234</td></tr>
        <tr><td>12/15</td><td>12/16</td><td>示例咖啡店</td><td>128.50</td><td>1234</td></tr>
        <tr><td>12/18</td><td>12/19</td><td>示例百货退货</td><td>-50.00</td><td>1234</td></tr>
        <tr><td>12/20</td><td>12/21</td><td>自动还款</td><td>-5,000.00</td><td>1234</td></tr>
        <tr><td>还款</td><td></td><td></td><td></td><td></td></tr>
        <tr><td>本期应还金额</td><td></td><td></td><td>1,000.00</td><td></td></tr>
      </table>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;

function buildCmbEmail(messageId: string, extraHeaders: string[] = []): string {
  return [
    "From: =?utf-8?B?" + toBase64(enc("招商银行信用卡中心 <service@example-bank.test>")) + "?=",
    "To: user@example.test",
    "Subject: =?utf-8?B?" + toBase64(enc("招商银行信用卡电子账单 2026年12月")) + "?=",
    "Date: Wed, 31 Dec 2026 10:00:00 +0800",
    "Message-ID: <" + messageId + ">",
    ...extraHeaders,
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
    toQuotedPrintable(enc("招商银行信用卡电子账单 2026年12月")),
    "",
    "--INNER",
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    toBase64(enc(CMB_HTML)),
    "",
    "--INNER--",
    "--OUTER--",
    "",
  ].join("\r\n");
}

describe("招商银行信用卡电子账单", () => {
  const result = parseBankEmail(buildCmbEmail("msg-001"));

  it("识别招行并解析出 4 条有效草稿", () => {
    expect(result.bankId).toBe("cmb");
    expect(result.sourceType).toBe("bank_email");
    expect(result.statementPeriod).toBe("2026-12");
    expect(result.drafts).toHaveLength(4);
  });

  it("正数金额记为支出、负数区分退款与还款", () => {
    const [first, , refund, repay] = result.drafts;
    expect(first?.direction).toBe("out");
    expect(first?.txType).toBe("expense");
    expect(first?.amountCents).toBe(12850);
    expect(first?.occurredAt).toBe("2026-12-15T00:00:00+08:00");
    expect(first?.accountHint).toBe("招商银行信用卡(1234)");
    expect(refund?.direction).toBe("in");
    expect(refund?.txType).toBe("refund");
    expect(refund?.amountCents).toBe(5000);
    expect(repay?.direction).toBe("in");
    expect(repay?.txType).toBe("transfer");
    expect(repay?.amountCents).toBe(500000);
  });

  it("同日同额同商户两笔独立消费均保留且 sourceRef 不同", () => {
    const refs = result.drafts.map((draft) => draft.sourceRef ?? "");
    expect(refs[0]).not.toBe(refs[1]);
    expect(refs[0]?.endsWith("#1")).toBe(true);
    expect(refs[1]?.endsWith("#2")).toBe(true);
  });

  it("小节标题行与合计行被过滤", () => {
    expect(result.drafts.some((draft) => draft.merchant.includes("本期应还金额"))).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  it("重复转发（不同 Message-ID）生成完全一致的 sourceRef 与 sourceHash", async () => {
    const forwarded = parseBankEmail(
      buildCmbEmail("msg-forward-999", ["X-Forwarded-By: user@example.test"]),
    );
    expect(forwarded.drafts.map((d) => d.sourceRef)).toEqual(result.drafts.map((d) => d.sourceRef));
    const hashesA = await Promise.all(result.drafts.map((draft) => computeSourceHash(draft)));
    const hashesB = await Promise.all(forwarded.drafts.map((draft) => computeSourceHash(draft)));
    expect(hashesB).toEqual(hashesA);
    expect(new Set(hashesA).size).toBe(4);
  });

  it("跨年回推：2027年01月账单里的 12/29 归入 2026 年", () => {
    const html = `<table><tr><th>交易日</th><th>交易摘要</th><th>人民币金额</th></tr>
      <tr><td>12/29</td><td>示例书店</td><td>66.00</td></tr></table>`;
    const raw = [
      "From: service@cc.cmbchina.com",
      "Subject: =?utf-8?B?" + toBase64(enc("招商银行信用卡电子账单 2027年01月")) + "?=",
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      toBase64(enc(html)),
      "",
    ].join("\r\n");
    const parsed = parseBankEmail(raw);
    expect(parsed.statementPeriod).toBe("2027-01");
    expect(parsed.drafts[0]?.occurredAt).toBe("2026-12-29T00:00:00+08:00");
  });

  it("纯文本招行账单回退解析", () => {
    const raw = [
      "From: service@cmbchina.com",
      "Subject: 招商银行信用卡电子账单 2026年11月",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "交易日  记账日  交易摘要  人民币金额  卡号末四位",
      "11/05   11/06   示例便利店  35.50   5678",
      "",
    ].join("\r\n");
    const parsed = parseBankEmail(raw);
    expect(parsed.bankId).toBe("cmb");
    expect(parsed.drafts).toHaveLength(1);
    expect(parsed.drafts[0]?.amountCents).toBe(3550);
    expect(parsed.drafts[0]?.accountHint).toBe("招商银行信用卡(5678)");
  });
});

describe("通用银行邮件表格兜底", () => {
  it("双列支出/收入：显式方向优先，退款关键词不翻转方向", () => {
    const html = `<table>
      <tr><th>交易日期</th><th>交易对方</th><th>支出</th><th>收入</th></tr>
      <tr><td>2026-10-08</td><td>示例商户（退款）</td><td>100.00</td><td></td></tr>
      <tr><td>2026-10-09</td><td>示例工资</td><td></td><td>8,000.00</td></tr>
    </table>`;
    const raw = [
      "From: notice@example-bank.test",
      "Subject: 电子账单",
      "Content-Type: text/html; charset=utf-8",
      "",
      html,
      "",
    ].join("\r\n");
    const parsed = parseBankEmail(raw);
    expect(parsed.bankId).toBe("generic");
    expect(parsed.drafts[0]?.direction).toBe("out");
    expect(parsed.drafts[0]?.txType).toBe("expense");
    expect(parsed.drafts[1]?.direction).toBe("in");
    expect(parsed.drafts[1]?.amountCents).toBe(800000);
  });

  it("显式 收/支=支出 不被退款词翻转", () => {
    const html = `<table>
      <tr><th>交易日期</th><th>交易摘要</th><th>收/支</th><th>交易金额</th></tr>
      <tr><td>2026-10-08</td><td>退款订单</td><td>支出</td><td>66.00</td></tr>
    </table>`;
    const raw = ["From: a@example-bank.test", "Subject: 账单明细", "Content-Type: text/html; charset=utf-8", "", html].join("\r\n");
    const parsed = parseBankEmail(raw);
    expect(parsed.drafts[0]?.direction).toBe("out");
    expect(parsed.drafts[0]?.txType).toBe("expense");
  });
});

describe("边界与异常", () => {
  it("非法 referenceDate / defaultTimezoneOffset 抛 RangeError", () => {
    const raw = buildCmbEmail("msg-002");
    expect(() => parseBankEmail(raw, { referenceDate: "not-a-date" })).toThrow(RangeError);
    expect(() => parseBankEmail(raw, { defaultTimezoneOffset: "0800" })).toThrow(RangeError);
    expect(() => parseBankEmail(raw, { defaultTimezoneOffset: "Z" })).not.toThrow();
  });

  it("非法日期 02/30 记录 invalid_datetime", () => {
    const html = `<table><tr><th>交易日</th><th>交易摘要</th><th>人民币金额</th></tr>
      <tr><td>02/30</td><td>示例商户</td><td>10.00</td></tr></table>`;
    const raw = [
      "From: service@cmbchina.com",
      "Subject: 招商银行信用卡电子账单 2026年02月",
      "Content-Type: text/html; charset=utf-8",
      "",
      html,
    ].join("\r\n");
    const parsed = parseBankEmail(raw);
    expect(parsed.drafts).toHaveLength(0);
    expect(parsed.warnings.some((w) => w.reason === "invalid_datetime")).toBe(true);
  });

  it("缺失账单年份记录 missing_statement_year", () => {
    const html = `<table><tr><th>交易日</th><th>交易摘要</th><th>人民币金额</th></tr>
      <tr><td>12/15</td><td>示例商户</td><td>10.00</td></tr></table>`;
    const raw = [
      "From: service@cmbchina.com",
      "Subject: 招商银行信用卡电子账单",
      "Content-Type: text/html; charset=utf-8",
      "",
      html,
    ].join("\r\n");
    const parsed = parseBankEmail(raw);
    expect(parsed.drafts).toHaveLength(0);
    expect(parsed.warnings.some((w) => w.reason === "missing_statement_year")).toBe(true);
  });

  it("金额为 0 记录 invalid_amount", () => {
    const html = `<table><tr><th>交易日</th><th>交易摘要</th><th>人民币金额</th></tr>
      <tr><td>2026-12-15</td><td>示例商户</td><td>0.00</td></tr></table>`;
    const raw = [
      "From: service@cmbchina.com",
      "Subject: 招商银行信用卡电子账单 2026年12月",
      "Content-Type: text/html; charset=utf-8",
      "",
      html,
    ].join("\r\n");
    expect(parseBankEmail(raw).warnings.some((w) => w.reason === "invalid_amount")).toBe(true);
  });

  it("非账单普通邮件必含警告", () => {
    const parsed = parseBankEmail("From: friend@example.test\r\nSubject: hi\r\n\r\n周末见");
    expect(parsed.drafts).toHaveLength(0);
    expect(parsed.warnings.length).toBeGreaterThan(0);
    expect(parsed.bankId).toBe("unknown");
  });

  it("空正文记录 empty_email_body", () => {
    const parsed = parseBankEmail("From: a@example.test\r\nSubject: x\r\n\r\n");
    expect(parsed.warnings[0]?.reason).toBe("empty_email_body");
  });

  it("canParse 不误判微信 / 支付宝 / 银行 CSV", () => {
    const wechat = [
      "微信支付账单明细,,,,,,,,,,,",
      "交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注",
      "2026-11-18 08:30:12,商户消费,示例店,拿铁,支出,18.80,招商银行(1234),支付成功,420000202611180001,M001,/",
    ].join("\n");
    const alipay = [
      "交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注",
      "2026-11-18 08:30:12,餐饮,示例店,拿铁,支出,18.80,余额,交易成功,202611180001,M001,/",
    ].join("\n");
    const bankCsv = ["交易日期,对方户名,交易金额", "2026-11-18,示例店,18.80"].join("\n");
    expect(bankEmailParser.canParse(wechat)).toBe(false);
    expect(bankEmailParser.canParse(alipay)).toBe(false);
    expect(bankEmailParser.canParse(bankCsv)).toBe(false);
    expect(bankEmailParser.canParse(buildCmbEmail("msg-003"))).toBe(true);
  });
});

describe("回归 Round 2：审查缺陷", () => {
  const cmbHtml = (rows: string): string =>
    ["From: service@cmbchina.com", "Subject: 招商银行信用卡电子账单 2026年12月", "Content-Type: text/html; charset=utf-8", "", rows].join("\r\n");

  it("主副卡不同尾号的同日同额同商户交易 sourceRef 可区分", () => {
    const html = `<table>
      <tr><th>交易日</th><th>交易摘要</th><th>人民币金额</th><th>卡号末四位</th></tr>
      <tr><td>2026-12-15</td><td>示例咖啡店</td><td>128.50</td><td>1234</td></tr>
      <tr><td>2026-12-15</td><td>示例咖啡店</td><td>128.50</td><td>5678</td></tr>
    </table>`;
    const parsed = parseBankEmail(cmbHtml(html));
    expect(parsed.drafts).toHaveLength(2);
    const refs = parsed.drafts.map((draft) => draft.sourceRef ?? "");
    expect(refs[0]).toContain("|1234|");
    expect(refs[1]).toContain("|5678|");
    expect(refs[0]).not.toBe(refs[1]);
    expect(parsed.drafts[0]?.accountHint).toBe("招商银行信用卡(1234)");
    expect(parsed.drafts[1]?.accountHint).toBe("招商银行信用卡(5678)");
  });

  it("Date Header 在 +0800 跨月凌晨正确回推账单年月", () => {
    const html = `<table><tr><th>交易日</th><th>交易摘要</th><th>人民币金额</th></tr>
      <tr><td>12/29</td><td>示例书店</td><td>66.00</td></tr></table>`;
    const raw = [
      "From: service@cmbchina.com",
      "Subject: 招商银行信用卡电子账单",
      "Date: Thu, 01 Jan 2027 01:00:00 +0800",
      "Content-Type: text/html; charset=utf-8",
      "",
      html,
    ].join("\r\n");
    const parsed = parseBankEmail(raw);
    expect(parsed.statementPeriod).toBe("2027-01");
    expect(parsed.drafts[0]?.occurredAt).toBe("2026-12-29T00:00:00+08:00");
  });

  it("非法 referenceDate 一律抛 RangeError，合法 YYYY-MM 正常", () => {
    const raw = buildCmbEmail("msg-r2");
    for (const bad of ["2026-02-30", "2026-12-invalid", "not-a-date", "2026-13"]) {
      expect(() => parseBankEmail(raw, { referenceDate: bad })).toThrow(RangeError);
    }
    expect(parseBankEmail(raw, { referenceDate: "2026-12" }).statementPeriod).toBe("2026-12");
  });

  it("明细表后紧跟尾部客服提示表时零多余警告", () => {
    const html = `<table><tr><th>交易日</th><th>交易摘要</th><th>人民币金额</th></tr>
      <tr><td>2026-12-15</td><td>示例商户</td><td>10.00</td></tr></table>
      <table><tr><td>招商银行客服热线</td><td>400-000-0000</td></tr></table>`;
    const parsed = parseBankEmail(cmbHtml(html));
    expect(parsed.drafts).toHaveLength(1);
    expect(parsed.warnings).toEqual([]);
  });

  it("HTML 仅含装饰表时回退 text/plain 明细", () => {
    const raw = [
      "From: service@cmbchina.com",
      "Subject: 招商银行信用卡电子账单 2026年12月",
      'Content-Type: multipart/alternative; boundary="B"',
      "",
      "--B",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "交易日  交易摘要  人民币金额",
      "12/15   示例便利店  35.50",
      "",
      "--B",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<table><tr><td>温馨提示</td></tr></table>",
      "",
      "--B--",
      "",
    ].join("\r\n");
    const parsed = parseBankEmail(raw);
    expect(parsed.drafts).toHaveLength(1);
    expect(parsed.drafts[0]?.amountCents).toBe(3550);
    expect(parsed.warnings).toEqual([]);
  });

  it("通用表 in+退款标 refund，out+退款不翻转方向", () => {
    const html = `<table>
      <tr><th>交易日期</th><th>交易摘要</th><th>收/支</th><th>交易金额</th></tr>
      <tr><td>2026-10-08</td><td>商户退款</td><td>收入</td><td>66.00</td></tr>
      <tr><td>2026-10-09</td><td>退款订单</td><td>支出</td><td>88.00</td></tr>
    </table>`;
    const raw = [
      "From: a@example-bank.test",
      "Subject: 账单明细",
      "Content-Type: text/html; charset=utf-8",
      "",
      html,
    ].join("\r\n");
    const parsed = parseBankEmail(raw);
    expect(parsed.drafts[0]?.direction).toBe("in");
    expect(parsed.drafts[0]?.txType).toBe("refund");
    expect(parsed.drafts[1]?.direction).toBe("out");
    expect(parsed.drafts[1]?.txType).toBe("expense");
  });
});
