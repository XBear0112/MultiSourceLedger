import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  alipayCsvParser,
  bankCsvParser,
  isXlsxBuffer,
  parseXlsxToCsv,
  reconcileIngestDrafts,
  wechatCsvParser,
} from "../../../packages/core/src/index.ts";

/** 先试严格 UTF-8，失败自动回退 GB18030（解决支付宝／银行 Windows 导出 GBK 乱码） */
export function decodeCsvBuffer(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030").decode(bytes);
  }
}

function readCsv(filePath) {
  return decodeCsvBuffer(new Uint8Array(readFileSync(filePath)));
}

/** 读入账单文件：.xlsx（ZIP 魔数）走零依赖解析器，其余按 CSV 文本解码 */
export async function readStatementText(filePath) {
  const bytes = new Uint8Array(readFileSync(filePath));
  if (isXlsxBuffer(bytes)) {
    return await parseXlsxToCsv(bytes);
  }
  return decodeCsvBuffer(bytes);
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

export function loadFixtureDrafts(fixtureDir) {
  const wechat = wechatCsvParser.parse(readCsv(path.join(fixtureDir, "wechat.example.csv")));
  const alipay = alipayCsvParser.parse(readCsv(path.join(fixtureDir, "alipay.example.csv")));
  const bank = bankCsvParser.parse(readCsv(path.join(fixtureDir, "bank.example.csv")));
  const ocr = readJson(path.join(fixtureDir, "ocr-drafts.example.json"));
  const expected = readJson(path.join(fixtureDir, "expected.example.json"));
  return { wechat: wechat.drafts, alipay: alipay.drafts, bank: bank.drafts, ocr, expected, warnings: [...wechat.warnings, ...alipay.warnings, ...bank.warnings] };
}

async function runSequence(groups) {
  let existing = [];
  const stats = { totalInput: 0, inserted: 0, skippedDuplicate: 0, merged: 0, enrichedMerchants: 0, flaggedPendingReview: 0 };
  for (const group of groups) {
    const result = await reconcileIngestDrafts(group, {}, existing);
    existing = result.transactions;
    for (const key of Object.keys(stats)) {
      stats[key] += result.stats[key];
    }
  }
  return { transactions: existing, stats };
}

function keyOf(sourceType, sourceRef) {
  return sourceType + ":" + sourceRef;
}

function keysOfRecord(record) {
  return record.mergedSources.map((source) => keyOf(source.sourceType, source.sourceRef ?? ""));
}

function totalExpense(transactions) {
  return transactions.filter((t) => t.txType === "expense").reduce((sum, t) => sum + t.amountCents, 0);
}

function analyze(transactions, expected) {
  const groupIndex = new Map();
  expected.groups.forEach((group, index) => {
    for (const key of group) {
      groupIndex.set(key, index);
    }
  });

  const perGroup = new Map();
  let mismerged = 0;
  for (const record of transactions) {
    const keys = keysOfRecord(record);
    const indexes = new Set(keys.map((key) => groupIndex.get(key)).filter((value) => value !== undefined));
    if (indexes.size > 1) {
      mismerged += 1;
      continue;
    }
    const index = indexes.size === 1 ? Array.from(indexes)[0] : -1;
    perGroup.set(index, (perGroup.get(index) ?? 0) + 1);
  }

  let duplicates = 0;
  for (const [, count] of perGroup) {
    if (count > 1) {
      duplicates += count - 1;
    }
  }
  for (let i = 0; i < expected.groups.length; i += 1) {
    if (!perGroup.has(i)) {
      duplicates += 1;
    }
  }

  const enriched = transactions.filter((t) => t.enrichedFromMerchant !== null).map((t) => t.merchant);
  const expectedEnriched = expected.enrichedMerchants;
  const enrichedHits = expectedEnriched.filter((merchant) => enriched.includes(merchant)).length;

  return {
    recordCount: transactions.length,
    mismerged,
    duplicates,
    enrichedMerchants: enriched,
    enrichedHits,
    totalExpenseCents: totalExpense(transactions),
    pendingReview: transactions.filter((t) => t.status === "pending_review").length,
  };
}

export async function evaluateSpike3Benchmark(fixtureDir) {
  const { wechat, alipay, bank, ocr, expected } = loadFixtureDrafts(fixtureDir);

  const forward = await runSequence([wechat, alipay, bank, ocr]);
  const reverse = await runSequence([bank, ocr, alipay, wechat]);
  const reimport = await runSequence([wechat, alipay, bank, ocr, wechat, alipay, bank]);

  const forwardMetrics = analyze(forward.transactions, expected);
  const reverseMetrics = analyze(reverse.transactions, expected);

  const duplicateRate = forwardMetrics.duplicates / Math.max(1, forwardMetrics.recordCount);
  const mismergeRate = forwardMetrics.mismerged / Math.max(1, forwardMetrics.recordCount);
  const merchantEnrichmentRate = forwardMetrics.enrichedHits / Math.max(1, expected.enrichedMerchants.length);

  const orderIndependent =
    forwardMetrics.recordCount === reverseMetrics.recordCount &&
    forwardMetrics.totalExpenseCents === reverseMetrics.totalExpenseCents &&
    JSON.stringify([...forwardMetrics.enrichedMerchants].sort()) ===
      JSON.stringify([...reverseMetrics.enrichedMerchants].sort());

  const reimportZeroAdded = reimport.transactions.length === forward.transactions.length;

  const metrics = {
    duplicateRate,
    mismergeRate,
    merchantEnrichmentRate,
    orderIndependent,
    reimportZeroAdded,
    finalTransactionCount: forwardMetrics.recordCount,
    expectedTransactionCount: expected.finalTransactionCount,
    totalExpenseCents: forwardMetrics.totalExpenseCents,
    expectedTotalExpenseCents: expected.totalExpenseCents,
    pendingReviewCount: forwardMetrics.pendingReview,
    expectedPendingReviewCount: expected.pendingReviewCount,
  };

  const passed =
    duplicateRate === 0 &&
    mismergeRate === 0 &&
    merchantEnrichmentRate === 1 &&
    orderIndependent === true &&
    reimportZeroAdded === true &&
    metrics.finalTransactionCount === expected.finalTransactionCount &&
    metrics.totalExpenseCents === expected.totalExpenseCents &&
    metrics.pendingReviewCount === expected.pendingReviewCount;

  return { passed, metrics, forwardStats: forward.stats, reverseStats: reverse.stats, reimportStats: reimport.stats };
}

/** 真实账单对帐：仅解析有传入的来源，未传入的来源视为空数组 */
export async function buildRealReport(sources) {
  const wechat = sources.wechatPath
    ? wechatCsvParser.parse(await readStatementText(sources.wechatPath))
    : { drafts: [], warnings: [] };
  const alipay = sources.alipayPath
    ? alipayCsvParser.parse(await readStatementText(sources.alipayPath))
    : { drafts: [], warnings: [] };
  const bank = sources.bankPath
    ? bankCsvParser.parse(await readStatementText(sources.bankPath))
    : { drafts: [], warnings: [] };
  const ocr = sources.draftsPath ? readJson(sources.draftsPath) : [];
  const result = await runSequence([wechat.drafts, alipay.drafts, bank.drafts, ocr]);
  return {
    mode: "real",
    stats: result.stats,
    pendingReview: result.transactions.filter((t) => t.status === "pending_review"),
    enriched: result.transactions
      .filter((t) => t.enrichedFromMerchant !== null)
      .map((t) => ({ merchant: t.merchant, from: t.enrichedFromMerchant })),
    totalExpenseCents: totalExpense(result.transactions),
    excludedTransfers: result.transactions.filter((t) => t.txType === "transfer"),
    warnings: [...wechat.warnings, ...alipay.warnings, ...bank.warnings],
  };
}

/** 写出报告：自动建立不存在的父目录，返回写入的绝对路径 */
export function writeSpike3Report(filePath, report) {
  const resolved = path.resolve(filePath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, JSON.stringify(report, null, 2), "utf8");
  return resolved;
}

const HELP = `用法：
  node spikes/m0-ingestion/spike3/evaluate.mjs [--fixture <dir>]
  node spikes/m0-ingestion/spike3/evaluate.mjs [--wechat <csv>] [--alipay <csv>] [--bank <csv>] [--drafts <json>] [--out <path>]
  node spikes/m0-ingestion/spike3/evaluate.mjs --help

说明：
  --fixture  跑合成脱敏基准（默认 spikes/m0-ingestion/spike3/fixtures）
  --wechat/--alipay/--bank/--drafts  任传其一即进入真实账单对帐模式；未传入的来源视为空数组`;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }

  const pathArg = (key) => (typeof args[key] === "string" ? args[key] : undefined);
  if (pathArg("wechat") || pathArg("alipay") || pathArg("bank") || pathArg("drafts")) {
    const report = await buildRealReport({
      wechatPath: pathArg("wechat"),
      alipayPath: pathArg("alipay"),
      bankPath: pathArg("bank"),
      draftsPath: pathArg("drafts"),
    });
    const outPath = pathArg("out");
    if (outPath) {
      writeSpike3Report(outPath, report);
    }
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const fixtureDir = args.fixture ?? "spikes/m0-ingestion/spike3/fixtures";
  const result = await evaluateSpike3Benchmark(fixtureDir);
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) {
    process.exitCode = 1;
  }
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  await main();
}
