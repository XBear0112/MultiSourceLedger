import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRealReport,
  decodeCsvBuffer,
  evaluateSpike3Benchmark,
  writeSpike3Report,
} from "../../spikes/m0-ingestion/spike3/evaluate.mjs";

describe("decodeCsvBuffer", () => {
  it("解码 UTF-8", () => {
    const bytes = new TextEncoder().encode("财付通-微信支付");
    expect(decodeCsvBuffer(bytes)).toBe("财付通-微信支付");
  });

  it("解码真实 GB18030 字节", () => {
    const gb18030 = new Uint8Array([0xb2, 0xc6, 0xb8, 0xb6, 0xcd, 0xa8]);
    expect(decodeCsvBuffer(gb18030)).toBe("财付通");
  });
});

describe("evaluateSpike3Benchmark", () => {
  it("合成脱敏基准全部指标达标", async () => {
    const result = await evaluateSpike3Benchmark("spikes/m0-ingestion/spike3/fixtures");
    expect(result.metrics.duplicateRate).toBe(0);
    expect(result.metrics.mismergeRate).toBe(0);
    expect(result.metrics.merchantEnrichmentRate).toBe(1);
    expect(result.metrics.orderIndependent).toBe(true);
    expect(result.metrics.reimportZeroAdded).toBe(true);
    expect(result.metrics.finalTransactionCount).toBe(24);
    expect(result.metrics.totalExpenseCents).toBe(142610);
    expect(result.metrics.pendingReviewCount).toBe(0);
    expect(result.passed).toBe(true);
  });
});

describe("回归：真实账单模式与报告写入", () => {
  it("仅提供 --wechat + --alipay（无 --bank）也能完成对帐，不回落合成夹具", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "spike3-real-"));
    try {
      const wechatPath = path.join(dir, "wechat.csv");
      const alipayPath = path.join(dir, "alipay.csv");
      writeFileSync(
        wechatPath,
        [
          "交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注",
          "2026-11-18 08:30:12,商户消费,瑞幸咖啡,拿铁,支出,18.80,零钱,支付成功,420000202611180001,M1,/",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        alipayPath,
        [
          "交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注",
          "2026-11-19 08:15:00,交通出行,深圳通,地铁乘车,支出,5.70,花呗,交易成功,202611190000100001,B1,/",
        ].join("\n"),
        "utf8",
      );
      const report = await buildRealReport({ wechatPath, alipayPath });
      expect(report.mode).toBe("real");
      expect(report.stats.totalInput).toBe(2);
      expect(report.stats.inserted).toBe(2);
      expect(report.totalExpenseCents).toBe(2450);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writeSpike3Report 自动建立不存在的父目录并写出合法 JSON", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "spike3-out-"));
    try {
      const target = path.join(dir, "nested", "deeper", "report.json");
      writeSpike3Report(target, { mode: "real", ok: true });
      expect(existsSync(target)).toBe(true);
      expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ mode: "real", ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
