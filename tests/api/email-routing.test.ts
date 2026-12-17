import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  handleEmailMessage,
  isRecipientAllowed,
  isSenderAllowed,
  type IncomingEmailMessage,
} from "../../apps/api/src/email/handler.ts";
import type { Env } from "../../apps/api/src/index.ts";
import { createSqliteExecutor } from "../../apps/api/src/db/sqlite-executor.ts";
import { SqlLedgerRepository } from "../../apps/api/src/db/sql-repository.ts";
import { ingestDraftsWithRepository, type IngestDraft } from "../../packages/core/src/index.ts";

const MIGRATION_SQL = readFileSync(
  new URL("../../apps/api/migrations/0001_init.sql", import.meta.url),
  "utf8",
);

const NOW = (): Date => new Date("2026-12-31T02:00:00.000Z");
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

interface EmailRow {
  date: string;
  posting: string;
  merchant: string;
  amount: string;
  last4: string;
}

const DEFAULT_ROWS: EmailRow[] = [
  { date: "12/15", posting: "12/16", merchant: "示例咖啡店", amount: "128.50", last4: "1234" },
  { date: "12/15", posting: "12/16", merchant: "示例咖啡店", amount: "128.50", last4: "1234" },
  { date: "12/18", posting: "12/19", merchant: "示例百货退货", amount: "-50.00", last4: "1234" },
  { date: "12/20", posting: "12/21", merchant: "自动还款", amount: "-5,000.00", last4: "1234" },
];

function buildCmbEmail(messageId: string, rows: EmailRow[] = DEFAULT_ROWS): string {
  const bodyRows = rows
    .map(
      (row) =>
        `<tr><td>${row.date}</td><td>${row.posting}</td><td>${row.merchant}</td><td>${row.amount}</td><td>${row.last4}</td></tr>`,
    )
    .join("");
  const html = `
<html><body>
<table><tr><td>
  <table>
    <tr><td>招商银行信用卡电子账单</td></tr>
    <tr><td>
      <table>
        <tr><th>交易日</th><th>记账日</th><th>交易摘要</th><th>人民币金额</th><th>卡号末四位</th></tr>
        ${bodyRows}
        <tr><td>还款</td><td></td><td></td><td></td><td></td></tr>
        <tr><td>本期应还金额</td><td></td><td></td><td>1,000.00</td><td></td></tr>
      </table>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;

  return [
    "From: =?utf-8?B?" + toBase64(enc("招商银行信用卡中心 <service@example-bank.test>")) + "?=",
    "To: ledger@mydomain.test",
    "Subject: =?utf-8?B?" + toBase64(enc("招商银行信用卡电子账单 2026年12月")) + "?=",
    "Date: Wed, 31 Dec 2026 10:00:00 +0800",
    "Message-ID: <" + messageId + ">",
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
    toBase64(enc(html)),
    "",
    "--INNER--",
    "--OUTER--",
    "",
  ].join("\r\n");
}

/** 0 交易的白名单通知邮件（无账务表格） */
function buildNoticeEmail(messageId: string): string {
  return [
    "From: service@example-bank.test",
    "To: ledger@mydomain.test",
    "Subject: =?utf-8?B?" + toBase64(enc("账户安全提示")) + "?=",
    "Date: Wed, 31 Dec 2026 10:00:00 +0800",
    "Message-ID: <" + messageId + ">",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "您的账户一切正常，无需操作。",
    "",
  ].join("\r\n");
}

interface MessageProbe {
  message: IncomingEmailMessage;
  rejects: string[];
  pulledChunks: () => number;
  readerRequested: () => boolean;
  cancelled: () => boolean;
}

function makeMessage(options: {
  from: string;
  to: string;
  raw: string | Uint8Array;
  rawSize?: number;
  chunkSize?: number;
}): MessageProbe {
  const bytes = typeof options.raw === "string" ? enc(options.raw) : options.raw;
  const chunkSize = options.chunkSize ?? 4096;
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize)));
  }

  let index = 0;
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++] as Uint8Array);
        pulled += 1;
        return;
      }
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });

  let readerRequested = false;
  const raw = {
    getReader() {
      readerRequested = true;
      return stream.getReader();
    },
  } as unknown as ReadableStream<Uint8Array>;

  const rejects: string[] = [];
  const message: IncomingEmailMessage = {
    from: options.from,
    to: options.to,
    raw,
    rawSize: options.rawSize ?? bytes.byteLength,
    setReject(reason: string) {
      rejects.push(reason);
    },
  };

  return {
    message,
    rejects,
    pulledChunks: () => pulled,
    readerRequested: () => readerRequested,
    cancelled: () => cancelled,
  };
}

let db: DatabaseSync;
let repo: SqlLedgerRepository;
let logs: Record<string, unknown>[];

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATION_SQL);
  db.exec("PRAGMA foreign_keys = ON;");
  repo = new SqlLedgerRepository(createSqliteExecutor(db));
  logs = [];
});

afterEach(() => {
  db.close();
});

function countRows(table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number };
  return Number(row.total);
}

function baseEnv(extra: Partial<Env> = {}): Env {
  return { ENVIRONMENT: "test", ...extra };
}

const deps = () => ({ repository: repo, now: NOW, logger: (p: Record<string, unknown>) => logs.push(p) });

describe("M4-B 发件人 / 收件人白名单（fail-closed）", () => {
  it("未配置 ALLOWED_EMAIL_SENDERS 时拒收且数据库零写入", async () => {
    const probe = makeMessage({
      from: "service@example-bank.test",
      to: "ledger@mydomain.test",
      raw: buildCmbEmail("m1"),
    });
    const result = await handleEmailMessage(probe.message, baseEnv(), deps());

    expect(result).toEqual({ ok: false, rejected: true, reason: "allowlist_not_configured" });
    expect(probe.rejects).toHaveLength(1);
    expect(probe.readerRequested()).toBe(false);
    expect(countRows("transactions")).toBe(0);
    expect(countRows("import_batches")).toBe(0);
  });

  it("白名单为空串 / 仅非法规则时同样 fail-closed", () => {
    expect(isSenderAllowed("a@b.com", undefined)).toBe(false);
    expect(isSenderAllowed("a@b.com", "   ")).toBe(false);
    expect(isSenderAllowed("a@b.com", "@")).toBe(false);
    expect(isSenderAllowed("a@b.com", "*.")).toBe(false);
  });

  it("发件人不在白名单时拒收", async () => {
    const probe = makeMessage({
      from: "attacker@evil.test",
      to: "ledger@mydomain.test",
      raw: buildCmbEmail("m2"),
    });
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "user@example.test" }),
      deps(),
    );

    expect(result).toEqual({ ok: false, rejected: true, reason: "sender_not_allowed" });
    expect(probe.rejects).toEqual(["Sender not allowed"]);
    expect(countRows("transactions")).toBe(0);
  });

  it("相似恶意域名 evilcmbchina.com 绝不被 @cmbchina.com 放行", async () => {
    expect(isSenderAllowed("attacker@evilcmbchina.com", "@cmbchina.com")).toBe(false);
    expect(isSenderAllowed("attacker@evilcmbchina.com", "*.cmbchina.com")).toBe(false);

    const probe = makeMessage({
      from: "attacker@evilcmbchina.com",
      to: "ledger@mydomain.test",
      raw: buildCmbEmail("m3"),
    });
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "@cmbchina.com" }),
      deps(),
    );
    expect(result).toEqual({ ok: false, rejected: true, reason: "sender_not_allowed" });
    expect(countRows("transactions")).toBe(0);
  });

  it("合法子域名被 @cmbchina.com / *.cmbchina.com 放行", async () => {
    expect(isSenderAllowed("service@cc.cmbchina.com", "@cmbchina.com")).toBe(true);
    expect(isSenderAllowed("service@cc.cmbchina.com", "*.cmbchina.com")).toBe(true);
    expect(isSenderAllowed("service@cmbchina.com", "@cmbchina.com")).toBe(true);
    expect(isSenderAllowed("Name <Service@CC.CMBChina.com>", " @CMBChina.com ")).toBe(true);

    const probe = makeMessage({
      from: "service@cc.cmbchina.com",
      to: "ledger@mydomain.test",
      raw: buildNoticeEmail("m4"),
    });
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "@cmbchina.com" }),
      deps(),
    );
    expect(result.ok).toBe(true);
    expect(probe.rejects).toHaveLength(0);
  });

  it("配置 EMAIL_INGEST_RECIPIENT 时错误收件人被拒收", async () => {
    expect(isRecipientAllowed("anything@x.test", undefined)).toBe(true);
    expect(isRecipientAllowed("ledger@mydomain.test", "ledger@mydomain.test")).toBe(true);
    expect(isRecipientAllowed("other@mydomain.test", "ledger@mydomain.test")).toBe(false);

    const probe = makeMessage({
      from: "service@example-bank.test",
      to: "other@mydomain.test",
      raw: buildCmbEmail("m5"),
    });
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({
        ALLOWED_EMAIL_SENDERS: "@example-bank.test",
        EMAIL_INGEST_RECIPIENT: "ledger@mydomain.test",
      }),
      deps(),
    );
    expect(result).toEqual({ ok: false, rejected: true, reason: "recipient_not_allowed" });
    expect(countRows("transactions")).toBe(0);
  });
});

describe("M4-B 体积双层防线", () => {
  it("rawSize 超限时立即拒收且不消费流", async () => {
    const probe = makeMessage({
      from: "service@example-bank.test",
      to: "ledger@mydomain.test",
      raw: buildCmbEmail("m6"),
      rawSize: 2_000_000,
    });
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "@example-bank.test", EMAIL_MAX_BYTES: "1024" }),
      deps(),
    );

    expect(result).toEqual({ ok: false, rejected: true, reason: "email_too_large" });
    expect(probe.readerRequested()).toBe(false);
    expect(probe.cancelled()).toBe(false);
  });

  it("rawSize 谎报偏小但实际流超限时读流中途取消并拒收", async () => {
    const probe = makeMessage({
      from: "service@example-bank.test",
      to: "ledger@mydomain.test",
      raw: buildCmbEmail("m7"),
      rawSize: 10,
      chunkSize: 512,
    });
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "@example-bank.test", EMAIL_MAX_BYTES: "1024" }),
      deps(),
    );

    expect(result).toEqual({ ok: false, rejected: true, reason: "email_too_large" });
    expect(probe.cancelled()).toBe(true);
    expect(countRows("transactions")).toBe(0);
  });
});

describe("M4-B 入库与幂等", () => {
  it("缺 DB 时调用 setReject 并返回 db_not_configured", async () => {
    const probe = makeMessage({
      from: "service@example-bank.test",
      to: "ledger@mydomain.test",
      raw: buildCmbEmail("m8"),
    });
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "@example-bank.test" }),
      { now: NOW, logger: (p) => logs.push(p) },
    );

    expect(result).toEqual({ ok: false, rejected: true, reason: "db_not_configured" });
    expect(probe.rejects).toEqual(["Server database is not configured"]);
    // 缺库时绝不能先把整封邮件读进内存
    expect(probe.readerRequested()).toBe(false);
  });

  it("白名单普通通知邮件（0 交易）不拒收、不写库", async () => {
    const probe = makeMessage({
      from: "service@example-bank.test",
      to: "ledger@mydomain.test",
      raw: buildNoticeEmail("m9"),
    });
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "@example-bank.test" }),
      deps(),
    );

    expect(result.ok).toBe(true);
    expect(probe.rejects).toHaveLength(0);
    if (result.ok && !result.ingested) {
      expect(result.warningCount).toBe(result.warningReasons.length);
    } else {
      throw new Error("expected ingested === false");
    }
    expect(countRows("transactions")).toBe(0);
    expect(countRows("import_batches")).toBe(0);
    expect(logs.some((entry) => entry.event === "email_skipped_empty")).toBe(true);
  });

  it("招行电子账单完整入库、脱敏日志与批次可回看", async () => {
    const categoryId = "cat_coffee";
    await repo.createCategory!({
      id: categoryId,
      parentId: null,
      name: "咖啡",
      txType: "expense",
      icon: "",
      color: "",
      sortOrder: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await repo.createClassificationRule!({
      id: "rule_coffee",
      name: "咖啡店",
      priority: 100,
      merchantPattern: "示例咖啡店",
      matchMode: "contains",
      targetTxType: null,
      targetCategoryId: categoryId,
      enabled: true,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const probe = makeMessage({
      from: "招商银行信用卡中心 <service@example-bank.test>",
      to: "ledger@mydomain.test",
      raw: buildCmbEmail("m10"),
    });
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "@example-bank.test" }),
      deps(),
    );

    expect(probe.rejects).toHaveLength(0);
    if (!result.ok || !result.ingested) {
      throw new Error("expected ingested");
    }
    expect(result.bankId).toBe("cmb");
    expect(result.statementPeriod).toBe("2026-12");
    expect(result.stats.totalInput).toBe(4);
    expect(result.stats.inserted).toBe(4);
    expect(countRows("transactions")).toBe(4);

    const batches = await repo.listImportBatches!(10);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.sourceType).toBe("bank_email");
    expect(batches[0]?.filename).toBe("email:cmb:2026-12");
    expect(batches[0]?.totalCount).toBe(4);
    expect(batches[0]?.insertedCount).toBe(4);

    const items = await repo.listTransactions({ limit: 50 });
    expect(items.every((tx) => tx.sourceType === "bank_email")).toBe(true);
    expect(items.some((tx) => tx.categoryId === categoryId)).toBe(true);

    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain("service@example-bank.test");
    expect(serialized).not.toContain("示例咖啡店");
    expect(serialized).not.toContain("12850");
    expect(serialized).not.toContain("128.50");
    expect(serialized).not.toContain("招商银行信用卡电子账单");
    expect(logs.some((entry) => entry.event === "email_ingested")).toBe(true);
  });

  it("同一账单换 Message-ID 重复转发全部 skippedDuplicate", async () => {
    const env = baseEnv({ ALLOWED_EMAIL_SENDERS: "@example-bank.test" });
    const first = makeMessage({
      from: "service@example-bank.test",
      to: "ledger@mydomain.test",
      raw: buildCmbEmail("m11-a"),
    });
    await handleEmailMessage(first.message, env, deps());
    expect(countRows("transactions")).toBe(4);

    const second = makeMessage({
      from: "service@example-bank.test",
      to: "ledger@mydomain.test",
      raw: buildCmbEmail("m11-b"),
    });
    const result = await handleEmailMessage(second.message, env, deps());

    if (!result.ok || !result.ingested) {
      throw new Error("expected ingested");
    }
    expect(result.stats.skippedDuplicate).toBe(result.stats.totalInput);
    expect(result.stats.inserted).toBe(0);
    expect(countRows("transactions")).toBe(4);
  });

  it("跨源去重：已有 ios_shortcut_ocr 同日同额草稿时 bank_email 不产生重复", async () => {
    const existing: IngestDraft = {
      sourceType: "ios_shortcut_ocr",
      occurredAt: "2026-12-15T00:00:00+08:00",
      amountCents: 12850,
      currency: "CNY",
      direction: "out",
      txType: "expense",
      merchant: "示例咖啡店",
    };
    await ingestDraftsWithRepository(repo, [existing], { now: () => NOW().toISOString() });
    expect(countRows("transactions")).toBe(1);

    const probe = makeMessage({
      from: "service@example-bank.test",
      to: "ledger@mydomain.test",
      raw: buildCmbEmail("m12", [
        { date: "12/15", posting: "12/16", merchant: "示例咖啡店", amount: "128.50", last4: "1234" },
      ]),
    });
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "@example-bank.test" }),
      deps(),
    );

    if (!result.ok || !result.ingested) {
      throw new Error("expected ingested");
    }
    expect(result.stats.inserted).toBe(0);
    expect(countRows("transactions")).toBe(1);
  });
});

/** 可定制 Date Header / 主题 / 明细行的招行账单邮件（dateHeader 传 null 则完全不带 Date 头） */
function buildCustomCmbEmail(options: {
  messageId: string;
  subject: string;
  dateHeader: string | null;
  rows: EmailRow[];
}): string {
  const bodyRows = options.rows
    .map(
      (row) =>
        `<tr><td>${row.date}</td><td>${row.posting}</td><td>${row.merchant}</td><td>${row.amount}</td><td>${row.last4}</td></tr>`,
    )
    .join("");
  const html = `
<html><body>
<table><tr><td>
  <table>
    <tr><td>招商银行信用卡电子账单</td></tr>
    <tr><td>
      <table>
        <tr><th>交易日</th><th>记账日</th><th>交易摘要</th><th>人民币金额</th><th>卡号末四位</th></tr>
        ${bodyRows}
      </table>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;

  return [
    "From: =?utf-8?B?" + toBase64(enc("招商银行信用卡中心 <service@example-bank.test>")) + "?=",
    "To: ledger@mydomain.test",
    "Subject: =?utf-8?B?" + toBase64(enc(options.subject)) + "?=",
    ...(options.dateHeader ? ["Date: " + options.dateHeader] : []),
    "Message-ID: <" + options.messageId + ">",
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
    toQuotedPrintable(enc(options.subject)),
    "",
    "--INNER",
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    toBase64(enc(html)),
    "",
    "--INNER--",
    "--OUTER--",
    "",
  ].join("\r\n");
}

describe("M4-B Round 2：账单期归属回归", () => {
  it("历史转发邮件按自身 Date Header 归属，绝不被当前月份覆盖", async () => {
    const probe = makeMessage({
      from: "service@example-bank.test",
      to: "ledger@mydomain.test",
      raw: buildCustomCmbEmail({
        messageId: "r2-a",
        subject: "招商银行信用卡电子账单",
        dateHeader: "Sun, 25 Oct 2026 10:00:00 +0800",
        rows: [
          { date: "10/18", posting: "10/19", merchant: "示例书店", amount: "66.00", last4: "1234" },
        ],
      }),
    });

    // 转发时间：2026-12（当前月份与邮件账单期不同）
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "@example-bank.test" }),
      deps(),
    );

    if (!result.ok || !result.ingested) {
      throw new Error("expected ingested");
    }
    expect(result.statementPeriod).toBe("2026-10");

    const items = await repo.listTransactions({ limit: 10 });
    expect(items).toHaveLength(1);
    expect(items[0]?.occurredAt.startsWith("2026-10-18")).toBe(true);
    expect(items[0]?.occurredAt.startsWith("2026-12")).toBe(false);

    const batches = await repo.listImportBatches!(10);
    expect(batches[0]?.filename).toBe("email:cmb:2026-10");
  });

  it("正文与 Date Header 均无年月时按 +08:00 本地年月兜底（跨月不回退）", async () => {
    const probe = makeMessage({
      from: "service@example-bank.test",
      to: "ledger@mydomain.test",
      raw: buildCustomCmbEmail({
        messageId: "r2-b",
        subject: "招商银行信用卡电子账单",
        dateHeader: null,
        rows: [
          { date: "12/29", posting: "12/30", merchant: "示例书店", amount: "66.00", last4: "1234" },
        ],
      }),
    });

    // UTC 2026-12-31T17:00Z == +08:00 的 2027-01-01 01:00
    const result = await handleEmailMessage(
      probe.message,
      baseEnv({ ALLOWED_EMAIL_SENDERS: "@example-bank.test" }),
      {
        repository: repo,
        now: () => new Date("2026-12-31T17:00:00.000Z"),
        logger: (p: Record<string, unknown>) => logs.push(p),
      },
    );

    if (!result.ok || !result.ingested) {
      throw new Error("expected ingested");
    }
    expect(result.statementPeriod).toBe("2027-01");

    const items = await repo.listTransactions({ limit: 10 });
    expect(items).toHaveLength(1);
    expect(items[0]?.occurredAt.startsWith("2026-12-29")).toBe(true);
  });
});
