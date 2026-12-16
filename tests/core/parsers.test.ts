import { describe, expect, it } from "vitest";
import {
  alipayCsvParser,
  bankCsvParser,
  findHeaderRowIndex,
  normalizeCsvDateTime,
  parseCsvRows,
  wechatCsvParser,
} from "../../packages/core/src/index.ts";

const WECHAT = [
  "微信支付账单明细,,,,,,,,,,,",
  "说明：本文件为示例脱敏数据。,,,,,,,,,,,",
  "交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注",
  '2026-11-18 08:30:12,商户消费,"瑞幸咖啡, 示例店",拿铁,支出,18.80,招商银行(1234),支付成功,420000202611180001\t,M001,/',
  "2026-11-28 09:00:00,退款,拼多多,退款,收入,199.00,零钱,已全额退款,420000202611280002,M002,/",
  "2026-12-01 09:30:00,零钱提现,招商银行(1234),零钱提现,支出,500.00,零钱,提现已到账,420000202612010003,M003,/",
  "2026-12-08 18:00:00,商户消费,京东商城,键盘,支出,299.00,招商银行(1234),交易关闭,420000202612080004,M004,/",
].join("\n");

const ALIPAY_NEW = [
  "支付宝交易记录明细查询,,,,,,,,,,,",
  "交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注",
  "2026-11-19 08:15:00,交通出行,深圳通,地铁乘车,支出,5.70,招商银行(1234),交易成功,202611190000100001,B001,/",
  "2026-11-26 09:00:00,投资理财,余额宝,余额宝转入,不计收支,1000.00,招商银行(1234),交易成功,202611260000100002,B002,/",
  "2026-11-30 10:00:00,退款,京东商城,退款-耳机,收入,199.00,花呗,退款成功,202611300000100003,B003,/",
  "2026-12-06 11:00:00,生活缴费,中国移动,话费充值,支出,100.00,招商银行(1234),交易关闭,202612060000100004,B004,/",
].join("\n");

const ALIPAY_OLD = [
  "交易号,交易创建时间,付款时间,交易对方,商品名称,金额（元）,收/支,交易状态",
  "202611190000200001,2026-11-19 08:15:00,2026-11-19 08:15:05,深圳通,地铁乘车,5.70,支出,交易成功",
].join("\n");

const BANK = [
  "交易日期,交易时间,支出金额,收入金额,对方户名,交易摘要,交易卡号,交易流水号",
  "2026-11-18,08:30:20,18.80,,财付通-微信支付,财付通-微信支付-瑞幸咖啡,1234,B001",
  "2026-12-02,10:00:00,3000.00,,招商银行信用卡,信用卡还款,1234,B002",
  "2026-12-05,10:00:00,,12000.00,示例科技有限公司,工资收入,1234,B003",
].join("\n");

describe("csv-utils", () => {
  it("解析引号内逗号、跳脱双引号与尾随制表符", () => {
    const rows = parseCsvRows('a,b\n"瑞幸咖啡, 示例店","他说""好"""\n');
    expect(rows).toHaveLength(2);
    expect(rows[1]?.cells[0]).toBe("瑞幸咖啡, 示例店");
    expect(rows[1]?.cells[1]).toBe('他说"好"');
  });

  it("跳过前言找到表头行", () => {
    const rows = parseCsvRows(WECHAT);
    expect(findHeaderRowIndex(rows, ["交易时间", "交易单号"])).toBe(2);
    expect(findHeaderRowIndex(rows, ["不存在的列"])).toBe(-1);
  });

  it("归一化多种日期时间并拒绝非法日历日", () => {
    expect(normalizeCsvDateTime("2026-11-18 08:30:12")).toBe("2026-11-18T08:30:12+08:00");
    expect(normalizeCsvDateTime("2026/11/18 08:30")).toBe("2026-11-18T08:30:00+08:00");
    expect(normalizeCsvDateTime("20261118 08:30:12")).toBe("2026-11-18T08:30:12+08:00");
    expect(normalizeCsvDateTime("2026-11-18")).toBe("2026-11-18T00:00:00+08:00");
    expect(normalizeCsvDateTime("2024-02-29")).toBe("2024-02-29T00:00:00+08:00");
    expect(normalizeCsvDateTime("2026-02-30 12:00")).toBeNull();
    expect(normalizeCsvDateTime("2026-13-01")).toBeNull();
  });
});

describe("wechatCsvParser", () => {
  it("跳过前言、清理制表符单号、正确分类退款与内部转账", () => {
    const result = wechatCsvParser.parse(WECHAT);
    expect(result.drafts).toHaveLength(3);
    const [expense, refund, transfer] = result.drafts;
    expect(expense?.merchant).toBe("瑞幸咖啡, 示例店");
    expect(expense?.sourceRef).toBe("420000202611180001");
    expect(expense?.amountCents).toBe(1880);
    expect(expense?.direction).toBe("out");
    expect(expense?.txType).toBe("expense");
    expect(expense?.accountHint).toBe("招商银行(1234)");
    expect(refund?.direction).toBe("in");
    expect(refund?.txType).toBe("refund");
    expect(transfer?.txType).toBe("transfer");
    expect(transfer?.direction).toBe("out");
  });

  it("交易关闭记录不入账并产生警告", () => {
    const result = wechatCsvParser.parse(WECHAT);
    expect(result.warnings.some((w) => w.reason.startsWith("skipped_non_settled_status"))).toBe(true);
    expect(result.drafts.some((d) => d.merchant === "京东商城")).toBe(false);
  });

  it("canParse 准确判定", () => {
    expect(wechatCsvParser.canParse(WECHAT)).toBe(true);
    expect(wechatCsvParser.canParse(ALIPAY_NEW)).toBe(false);
    expect(wechatCsvParser.canParse(BANK)).toBe(false);
  });
});

describe("alipayCsvParser", () => {
  it("新版格式：余额宝转入为内部转账、退款与交易关闭", () => {
    const result = alipayCsvParser.parse(ALIPAY_NEW);
    expect(result.drafts).toHaveLength(3);
    const [metro, yeb, refund] = result.drafts;
    expect(metro?.amountCents).toBe(570);
    expect(metro?.categoryHint).toBe("交通出行");
    expect(yeb?.txType).toBe("transfer");
    expect(yeb?.direction).toBe("out");
    expect(refund?.txType).toBe("refund");
    expect(result.warnings.some((w) => w.reason.startsWith("skipped_non_settled_status"))).toBe(true);
  });

  it("旧版格式同样可解析", () => {
    const result = alipayCsvParser.parse(ALIPAY_OLD);
    expect(result.drafts).toHaveLength(1);
    expect(result.drafts[0]?.sourceRef).toBe("202611190000200001");
    expect(result.drafts[0]?.amountCents).toBe(570);
  });

  it("canParse 不误判微信与银行", () => {
    expect(alipayCsvParser.canParse(ALIPAY_NEW)).toBe(true);
    expect(alipayCsvParser.canParse(ALIPAY_OLD)).toBe(true);
    expect(alipayCsvParser.canParse(WECHAT)).toBe(false);
    expect(alipayCsvParser.canParse(BANK)).toBe(false);
  });
});

describe("bankCsvParser", () => {
  it("双栏支出/收入、合并日期与时间、信用卡还款为内部转账", () => {
    const result = bankCsvParser.parse(BANK);
    expect(result.drafts).toHaveLength(3);
    const [gateway, repay, salary] = result.drafts;
    expect(gateway?.occurredAt).toBe("2026-11-18T08:30:20+08:00");
    expect(gateway?.merchant).toBe("财付通-微信支付");
    expect(gateway?.direction).toBe("out");
    expect(repay?.txType).toBe("transfer");
    expect(salary?.direction).toBe("in");
    expect(salary?.txType).toBe("income");
    expect(salary?.amountCents).toBe(1200000);
  });

  it("单栏正负号格式可解析", () => {
    const result = bankCsvParser.parse(
      ["交易时间,交易金额,对方户名,交易流水号", "2026-11-18 08:30:20,-18.80,财付通,B009"].join("\n"),
    );
    expect(result.drafts[0]?.amountCents).toBe(1880);
    expect(result.drafts[0]?.direction).toBe("out");
  });

  it("canParse 准确判定", () => {
    expect(bankCsvParser.canParse(BANK)).toBe(true);
    expect(bankCsvParser.canParse(WECHAT)).toBe(false);
  });
});

describe("回归：bankCsvParser 不误判平台专属账单", () => {
  it("支付寶新版与旧版 CSV 一律回 false", () => {
    expect(bankCsvParser.canParse(ALIPAY_NEW)).toBe(false);
    expect(bankCsvParser.canParse(ALIPAY_OLD)).toBe(false);
    expect(bankCsvParser.canParse(BANK)).toBe(true);
  });
});

describe("回归：支付宝原始支出列不被翻转为退款", () => {
  const ALIPAY_REFUNDED = [
    "交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注",
    "2026-11-29 15:20:00,数码电器,京东商城,蓝牙耳机,支出,199.00,花呗,退款成功,202611290000100005,B005,/",
    "2026-11-30 10:00:00,退款,京东商城,退款-蓝牙耳机,不计收支,199.00,花呗,退款成功,202611300000100006,B006,/",
  ].join("\n");

  it("支出列维持 out/expense，非支出退款列判为 in/refund", () => {
    const result = alipayCsvParser.parse(ALIPAY_REFUNDED);
    expect(result.drafts).toHaveLength(2);
    expect(result.drafts[0]?.direction).toBe("out");
    expect(result.drafts[0]?.txType).toBe("expense");
    expect(result.drafts[1]?.direction).toBe("in");
    expect(result.drafts[1]?.txType).toBe("refund");
  });
});

describe("回归：银行同时存在交易日期与完整日期时间", () => {
  it("不会因重复拼接而整列作废", () => {
    const rows = [
      "交易日期,交易时间,支出金额,收入金额,对方户名,交易摘要,交易卡号,交易流水号",
      "2026-11-18,2026-11-18 08:30:20,18.80,,财付通-微信支付,摘要,1234,B001",
    ].join("\n");
    const result = bankCsvParser.parse(rows);
    expect(result.drafts).toHaveLength(1);
    expect(result.drafts[0]?.occurredAt).toBe("2026-11-18T08:30:20+08:00");
    expect(result.warnings).toHaveLength(0);
  });
});

describe("回归：商户占位符归一化", () => {
  it("交易对方与商品皆为 / 时回空字串", () => {
    const rows = [
      "交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注",
      "2026-11-18 08:30:12,商户消费,/,/,支出,18.80,零钱,支付成功,420000202611180099,M099,/",
    ].join("\n");
    const result = wechatCsvParser.parse(rows);
    expect(result.drafts[0]?.merchant).toBe("");
  });
});

describe("Excel 1900 序列号日期", () => {
  it("微信 .xlsx 序列号还原为 ISO-8601 且越界回 null", () => {
    expect(normalizeCsvDateTime("46369.547534722224")).toBe("2026-12-13T13:08:27+08:00");
    expect(normalizeCsvDateTime("25569")).toBe("1970-01-01T00:00:00+08:00");
    expect(normalizeCsvDateTime("12345")).toBeNull();
    expect(normalizeCsvDateTime("99999")).toBeNull();
    // 8 位纯数字不受序列号分支影响
    expect(normalizeCsvDateTime("20261118")).toBe("2026-11-18T00:00:00+08:00");
  });
});

describe("表头未命中必须发出 header_not_found 警告", () => {
  const NO_HEADER = "这不是任何平台的账单\n第二行同样没有表头";

  it("三大解析器都不静默回空", () => {
    for (const parser of [wechatCsvParser, alipayCsvParser, bankCsvParser]) {
      const result = parser.parse(NO_HEADER);
      expect(result.drafts).toHaveLength(0);
      expect(result.warnings.some((w) => w.reason === "header_not_found")).toBe(true);
    }
  });

  it("空输入不产生噪音警告", () => {
    expect(wechatCsvParser.parse("").warnings).toHaveLength(0);
  });
});
