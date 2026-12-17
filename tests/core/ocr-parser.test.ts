import { describe, expect, it } from "vitest";
import { parseOcrRawText } from "../../packages/core/src/index.ts";

describe("parseOcrRawText 参数校验与空输入", () => {
  it("throws TypeError when rawText is not a string", () => {
    expect(() => parseOcrRawText(123 as unknown as string)).toThrow(TypeError);
  });

  it("returns a safe empty result for blank text", () => {
    const result = parseOcrRawText("   \n  ");
    expect(result.ok).toBe(false);
    expect(result.amountCents).toBeNull();
    expect(result.occurredAt).toBeNull();
    expect(result.merchant).toBeNull();
    expect(result.missingFields).toEqual(["amount", "occurredAt", "merchant"]);
    expect(result.draft).toBeNull();
    expect(result.confidence).toBe(0);
  });

  it("rejects an invalid defaultTimezoneOffset with RangeError", () => {
    expect(() => parseOcrRawText("¥1.00", { defaultTimezoneOffset: "8" })).toThrow(RangeError);
    expect(() => parseOcrRawText("¥1.00", { defaultTimezoneOffset: "+99:00" })).toThrow(RangeError);
    expect(() => parseOcrRawText("¥1.00", { defaultTimezoneOffset: "Z" })).not.toThrow();
  });

  it("rejects an unparsable capturedAt with RangeError", () => {
    expect(() => parseOcrRawText("¥1.00", { capturedAt: "not-a-date" })).toThrow(RangeError);
  });
});

describe("parseOcrRawText 真实版面解析", () => {
  it("解析微信支付成功页（无时间回退 capturedAt，忽略 iOS 状态栏）", () => {
    const result = parseOcrRawText(
      "9:41\n5G\n100%\n微信支付\n支付成功\n瑞幸咖啡\n¥18.80\n完成",
      { capturedAt: "2026-12-15T12:31:10+08:00" },
    );
    expect(result.ok).toBe(true);
    expect(result.channel).toBe("wechat");
    expect(result.amountCents).toBe(1880);
    expect(result.amountFormatted).toBe("18.80");
    expect(result.occurredAt).toBe("2026-12-15T12:31:10+08:00");
    expect(result.occurredAtSource).toBe("captured_at_fallback");
    expect(result.merchant).toBe("瑞幸咖啡");
    expect(result.direction).toBe("out");
    expect(result.txType).toBe("expense");
    expect(result.confidence).toBe(0.9);
    expect(result.draft?.rawPayload).toContain("瑞幸咖啡");
  });

  it("实付优先于原价与优惠干扰行", () => {
    const result = parseOcrRawText(
      "微信支付\n支付成功\n星巴克咖啡\n原价 ¥26.00\n已优惠 ¥7.20\n实付金额\n¥15.80\n支付方式\n零钱",
      { capturedAt: "2026-12-16T09:05:00+08:00" },
    );
    expect(result.amountCents).toBe(1580);
    expect(result.merchant).toBe("星巴克咖啡");
    expect(result.accountHint).toBe("零钱");
  });

  it("解析微信账单详情页（精确时间、交易单号、负数金额）", () => {
    const result = parseOcrRawText(
      "微信支付\n账单详情\n商户全称\n美团外卖\n交易时间\n2026-12-14 18:42:07\n交易金额\n-32.50\n交易单号\n420000202612140001234567",
    );
    expect(result.ok).toBe(true);
    expect(result.amountCents).toBe(3250);
    expect(result.occurredAt).toBe("2026-12-14T18:42:07+08:00");
    expect(result.occurredAtSource).toBe("extracted");
    expect(result.merchant).toBe("美团外卖");
    expect(result.sourceRef).toBe("420000202612140001234567");
  });

  it("识别退款方向与类型", () => {
    const result = parseOcrRawText("微信支付\n退款成功\n退款金额\n¥45.00\n收款方\n拼多多\n交易时间\n2026-12-13 10:15:30");
    expect(result.direction).toBe("in");
    expect(result.txType).toBe("refund");
    expect(result.amountCents).toBe(4500);
  });

  it("识别支付宝付款成功页与花呗账户提示", () => {
    const result = parseOcrRawText("支付宝\n付款成功\n付款给\n盒马鲜生\n-58.90\n付款方式\n花呗\n9:41", {
      capturedAt: "2026-12-12T19:20:00+08:00",
    });
    expect(result.channel).toBe("alipay");
    expect(result.amountCents).toBe(5890);
    expect(result.merchant).toBe("盒马鲜生");
    expect(result.accountHint).toBe("花呗");
  });

  it("识别余额宝转入为内部转账", () => {
    const result = parseOcrRawText("支付宝\n余额宝转入\n收款方\n余额宝\n交易金额\n1000.00\n交易时间\n2026-12-10 09:00:00");
    expect(result.direction).toBe("out");
    expect(result.txType).toBe("transfer");
    expect(result.amountCents).toBe(100000);
  });

  it("识别显式加号金额为收入", () => {
    const result = parseOcrRawText("支付宝\n收款成功\n对方户名\n示例设计工作室\n+128.00\n交易时间\n2026-12-09 14:22:41");
    expect(result.direction).toBe("in");
    expect(result.txType).toBe("income");
    expect(result.amountCents).toBe(12800);
  });

  it("解析银行 App 截屏（尾号干扰、RMB 前缀）", () => {
    const result = parseOcrRawText("招商银行\n交易详情\n商户名称\n全家便利店\n交易金额\nRMB 56.00\n交易时间\n2026/12/08 12:30:18\n交易卡号\n尾号1234");
    expect(result.channel).toBe("bank");
    expect(result.amountCents).toBe(5600);
    expect(result.occurredAt).toBe("2026-12-08T12:30:18+08:00");
    expect(result.merchant).toBe("全家便利店");
  });

  it("解析无年份银行短信并按 capturedAt 推算年份", () => {
    const result = parseOcrRawText("【建设银行】您尾号5678的储蓄卡12月15日12:30消费人民币35.50元，商户：全家便利店。", {
      capturedAt: "2026-12-15T12:35:00+08:00",
    });
    expect(result.channel).toBe("bank");
    expect(result.amountCents).toBe(3550);
    expect(result.occurredAt).toBe("2026-12-15T12:30:00+08:00");
    expect(result.merchant).toBe("全家便利店");
  });

  it("跨年边界：capturedAt 为次年 1 月时回推上一年", () => {
    const result = parseOcrRawText("【中国银行】您尾号4321的信用卡12月31日20:15支出88.00元，商户：京东商城。", {
      capturedAt: "2027-01-01T09:00:00+08:00",
    });
    expect(result.occurredAt).toBe("2026-12-31T20:15:00+08:00");
    expect(result.amountCents).toBe(8800);
  });

  it("拒绝非法日期 2026-02-30", () => {
    const result = parseOcrRawText("招商银行\n交易时间\n2026-02-30 12:00\n交易金额\n¥10.00\n商户名称\n测试商户");
    expect(result.occurredAt).toBeNull();
    expect(result.missingFields).toContain("occurredAt");
    expect(result.ok).toBe(false);
  });

  it("解析短信内联商户（在…消费 / 向…支付）", () => {
    const a = parseOcrRawText("【兴业银行】您尾号1111的信用卡12月05日19:30在美团外卖消费人民币42.60元。", {
      capturedAt: "2026-12-05T20:00:00+08:00",
    });
    expect(a.merchant).toBe("美团外卖");
    expect(a.amountCents).toBe(4260);

    const b = parseOcrRawText("【中信银行】您尾号2222的储蓄卡12月04日08:45向瑞幸咖啡支付人民币15.80元。", {
      capturedAt: "2026-12-04T09:00:00+08:00",
    });
    expect(b.merchant).toBe("瑞幸咖啡");
    expect(b.amountCents).toBe(1580);
  });

  it("识别信用卡还款为内部转账", () => {
    const result = parseOcrRawText("平安银行\n信用卡还款\n交易金额\n3000.00\n交易时间\n2026-12-06 11:11:11\n对方户名\n平安银行信用卡");
    expect(result.txType).toBe("transfer");
    expect(result.direction).toBe("out");
    expect(result.amountCents).toBe(300000);
  });

  it("纯噪声文本不产生金额与商户", () => {
    const result = parseOcrRawText("9:41\n5G\n100%\n完成\n返回");
    expect(result.ok).toBe(false);
    expect(result.amountCents).toBeNull();
    expect(result.merchant).toBeNull();
    expect(result.missingFields).toEqual(["amount", "occurredAt", "merchant"]);
  });
});

describe("parseOcrRawText 真实 iOS OCR 截图回归（完全脱敏）", () => {
  it("招行简体版面 1：前导图标噪声 + 金额尾随图标 0", () => {
    const result = parseOcrRawText(
      [
        "23:521",
        "：！！！今89",
        "招商银行",
        "交易详情",
        "一 浙江网商银行股份有限公司",
        "- ¥1.000",
        "余额￥1,234.56",
        "交易卡号",
        "尾号0001",
        "交易时间",
        "2026-12-15 10:33:47",
      ].join("\n"),
    );
    expect(result.channel).toBe("bank");
    expect(result.merchant).toBe("浙江网商银行股份有限公司");
    expect(result.amountCents).toBe(100);
    expect(result.occurredAt).toBe("2026-12-15T10:33:47+08:00");
  });

  it("招行简体版面 2：前导图标噪声 + 金额尾随图标 0", () => {
    const result = parseOcrRawText(
      [
        "23:520",
        "：！！今89",
        "招商银行",
        "交易详情",
        "日 网易支付-网易游戏充值助手",
        "- ¥26.990",
        "余额￥2,345.67",
        "交易卡号",
        "尾号0002",
        "交易时间",
        "2026-12-14 09:48:30",
      ].join("\n"),
    );
    expect(result.merchant).toBe("网易支付-网易游戏充值助手");
    expect(result.amountCents).toBe(2699);
    expect(result.occurredAt).toBe("2026-12-14T09:48:30+08:00");
  });

  it("支付宝繁体双栏版面 3：繁体标签 + 标签块防污染", () => {
    const result = parseOcrRawText(
      [
        "23:511",
        "：！！今89",
        "賬單詳情",
        "支付時間",
        "付款方式",
        "商品說明",
        "乘車時間",
        "支付獎勵",
        "收款方全稱",
        "深圳通",
        "-5.70",
        "自動扣款成功",
        "2026-12-15 19:56:30",
        "交易卡號",
        "0001",
        "深圳市深圳通有限公司",
      ].join("\n"),
    );
    expect(result.merchant).toBe("深圳通");
    expect(result.amountCents).toBe(570);
    expect(result.occurredAt).toBe("2026-12-15T19:56:30+08:00");
    expect(result.accountHint).not.toBe("商品說明");
    expect(result.accountHint).not.toBe("商品说明");
  });

  it("商户名无空白分隔时绝不剥除首字", () => {
    const a = parseOcrRawText("微信支付\n支付成功\n一点点\n¥12.00", {
      capturedAt: "2026-12-15T12:00:00+08:00",
    });
    expect(a.merchant).toBe("一点点");

    const b = parseOcrRawText("微信支付\n支付成功\n日料店\n¥88.00", {
      capturedAt: "2026-12-15T12:00:00+08:00",
    });
    expect(b.merchant).toBe("日料店");
  });

  it("标签前缀不误匹配：商户单号 / 收款方备注 / 联系商户", () => {
    const a = parseOcrRawText(
      "微信支付\n商户单号 1234567890\n星巴克咖啡\n¥18.00",
      { capturedAt: "2026-12-15T12:00:00+08:00" },
    );
    expect(a.merchant).toBe("星巴克咖啡");

    const b = parseOcrRawText(
      "支付宝\n收款方备注 午餐\n盒马鲜生\n-58.90",
      { capturedAt: "2026-12-15T12:00:00+08:00" },
    );
    expect(b.merchant).toBe("盒马鲜生");

    const c = parseOcrRawText(
      "微信支付\n支付成功\n联系商户\n瑞幸咖啡\n¥18.00",
      { capturedAt: "2026-12-15T12:00:00+08:00" },
    );
    expect(c.merchant).toBe("瑞幸咖啡");
  });

  it("裸无货币符号带尾随图标 0 的 -26.990 解析为 2699", () => {
    const result = parseOcrRawText(
      "招商银行\n交易详情\n示例便利店\n-26.990\n交易时间\n2026-12-14 09:48:30",
    );
    expect(result.amountCents).toBe(2699);
    expect(result.merchant).toBe("示例便利店");
  });
});

describe("parseOcrRawText 千分位与噪声回归", () => {
  it("支持千分位金额 ¥1,234.50", () => {
    const r = parseOcrRawText("微信支付\n支付成功\n示例航空\n¥1,234.50", {
      capturedAt: "2026-12-15T12:31:10+08:00",
    });
    expect(r.amountCents).toBe(123450);
    expect(r.merchant).toBe("示例航空");
  });

  it("支持千分位金额 消费人民币1,280.00元", () => {
    const r = parseOcrRawText(
      "【招商银行】您尾号1234的信用卡12月15日12:30消费人民币1,280.00元，商户：示例酒店。",
      { capturedAt: "2026-12-15T12:35:00+08:00" },
    );
    expect(r.amountCents).toBe(128000);
    expect(r.merchant).toBe("示例酒店");
  });

  it("支持带符号千分位金额 -2,500.00", () => {
    const r = parseOcrRawText("微信支付\n交易金额\n-2,500.00\n商户名称\n示例航空", {
      capturedAt: "2026-12-15T12:31:10+08:00",
    });
    expect(r.amountCents).toBe(250000);
  });

  it("同行「尾号 + 消费金额 + 商户 + 可用额度」只取真实消费", () => {
    const r = parseOcrRawText(
      "【招商银行】您尾号1234的信用卡12月15日12:30消费人民币35.50元，商户：全家便利店，当前可用额度45,000.00元。",
      { capturedAt: "2026-12-15T12:35:00+08:00" },
    );
    expect(r.amountCents).toBe(3550);
    expect(r.merchant).toBe("全家便利店");
    expect(r.occurredAt).toBe("2026-12-15T12:30:00+08:00");
  });

  it("两行短信中客服热线 95555 不被当成金额", () => {
    const r = parseOcrRawText(
      "【招商银行】您尾号1234的信用卡12月15日12:30消费人民币35.50元\n客服热线95555",
      { capturedAt: "2026-12-15T12:35:00+08:00" },
    );
    expect(r.amountCents).toBe(3550);
  });

  it("同行「商户 + 客服热线」不会把客服文案拼进商户名", () => {
    const r = parseOcrRawText(
      "【建设银行】您尾号5678的储蓄卡12月15日12:30消费人民币35.50元，商户：全家便利店，如有疑问请致电95555。",
      { capturedAt: "2026-12-15T12:35:00+08:00" },
    );
    expect(r.amountCents).toBe(3550);
    expect(r.merchant).toBe("全家便利店");
  });

  it("裸整数客服号 95555 不被误判为金额", () => {
    const r = parseOcrRawText("招商银行\n客服热线\n95555\n完成");
    expect(r.amountCents).toBeNull();
  });

  it("裸整数年份 2026 不被误判为金额", () => {
    const r = parseOcrRawText("微信支付\n2026\n完成");
    expect(r.amountCents).toBeNull();
  });

  it("紧接金额标签的裸整数仍被解析（交易金额 / 100 → 10000）", () => {
    const r = parseOcrRawText("微信支付\n交易金额\n100\n商户名称\n示例便利店", {
      capturedAt: "2026-12-15T12:31:10+08:00",
    });
    expect(r.amountCents).toBe(10000);
  });

  it("不把「您在12月15日12:30消费」中的日期当成商户", () => {
    const r = parseOcrRawText("【招商银行】您在12月15日12:30消费人民币35.50元。", {
      capturedAt: "2026-12-15T12:35:00+08:00",
    });
    expect(r.amountCents).toBe(3550);
    expect(r.merchant).toBeNull();
    expect(r.missingFields).toContain("merchant");
  });
});

describe("parseOcrRawText 双栏标签块与连写金额回归（完全脱敏合成样本）", () => {
  it("回归 1：支付宝繁体双栏「賬單詳情」不把「訂單號」当商户", () => {
    const result = parseOcrRawText(
      [
        "支付寶",
        "賬單詳情",
        "支付時間",
        "付款方式",
        "商品說明",
        "支付獎勵",
        "訂單號",
        "商家訂單號",
        "2026-12-17 10:44:13",
        "招商銀行信用卡（1234）＞",
        "淘宝闪购",
        "-23.00",
        "2026121700000000000000000001",
      ].join("\n"),
    );
    expect(result.ok).toBe(true);
    expect(result.channel).toBe("alipay");
    expect(result.amountCents).toBe(2300);
    expect(result.merchant).toBe("淘宝闪购");
    expect(result.merchant).not.toBe("訂單號");
    expect(result.occurredAt).toBe("2026-12-17T10:44:13+08:00");
    expect(result.accountHint).toBe("招商銀行信用卡（1234）");
    expect(result.sourceRef).toBe("2026121700000000000000000001");
  });

  it("回归 2：无标点连写「总优惠¥13.98实付￥23」＋赔付干扰＋支付方式穿透", () => {
    const result = parseOcrRawText(
      [
        "23:18",
        "5G",
        "←商家正在备餐",
        "闪购专送",
        "闪购 测试砂锅土豆粉面（示例店）",
        "共1件",
        "总优惠¥13.98实付￥23",
        "送达赔2元",
        "支付方式",
        "支付宝",
        "订单信息～",
        "价格明细",
        "支付时间",
        "2026-12-17 11:20:05",
        "订单号",
        "2026121700000000000000000002",
      ].join("\n"),
    );
    expect(result.ok).toBe(true);
    expect(result.amountCents).toBe(2300);
    expect(result.amountCents).not.toBe(200);
    expect(result.amountCents).not.toBe(1398);
    expect(result.merchant).toBe("闪购 测试砂锅土豆粉面（示例店）");
    expect(result.accountHint).toBe("支付宝");
    expect(result.accountHint).not.toBe("订单信息～");
    expect(result.sourceRef).toBe("2026121700000000000000000002");
  });

  it("回归 3：16 位银行卡号不被双栏单号兜底误抽为 sourceRef", () => {
    const result = parseOcrRawText(
      [
        "支付寶",
        "賬單詳情",
        "訂單號",
        "商家訂單號",
        "商品說明",
        "6222021234561234",
        "淘宝闪购",
        "-23.00",
      ].join("\n"),
      { capturedAt: "2026-12-17T10:44:13+08:00" },
    );
    expect(result.amountCents).toBe(2300);
    expect(result.sourceRef).toBeUndefined();
  });

  it("回归 3b：新增噪声规则为整行精确匹配，不误杀正常商户名", () => {
    const r = parseOcrRawText("微信支付\n支付成功\n发票便利店\n¥12.00", {
      capturedAt: "2026-12-17T10:44:13+08:00",
    });
    expect(r.merchant).toBe("发票便利店");
    expect(r.amountCents).toBe(1200);
  });
});
