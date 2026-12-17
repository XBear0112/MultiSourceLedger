import { Hono } from "hono";
import { serializeTransactionsCsv, type ExportJsonBundle } from "@ledger/core";
import type { Env } from "../index.ts";
import type { RouteDeps } from "./shared.ts";

function dateStamp(iso: string): string {
  return iso.slice(0, 10).replace(/-/g, "");
}

export function createExportRoutes(deps: RouteDeps) {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/api/export", async (c) => {
    const repo = deps.resolveRepository(c);
    if (
      !repo ||
      !repo.listAllTransactions ||
      !repo.listCategories ||
      !repo.listAccounts ||
      !repo.listClassificationRules
    ) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await deps.resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    const query = c.req.query();
    const format = query.format ?? "json";
    if (format !== "json" && format !== "csv") {
      return c.json({ ok: false, error: "format must be 'json' | 'csv'" }, 400);
    }

    const from = query.from;
    const to = query.to;
    if (from !== undefined && Number.isNaN(Date.parse(from))) {
      return c.json({ ok: false, error: "from must be a valid ISO-8601 timestamp" }, 400);
    }
    if (to !== undefined && Number.isNaN(Date.parse(to))) {
      return c.json({ ok: false, error: "to must be a valid ISO-8601 timestamp" }, 400);
    }
    if (from !== undefined && to !== undefined && Date.parse(to) < Date.parse(from)) {
      return c.json({ ok: false, error: "to must be >= from" }, 400);
    }

    const filter = {
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    };
    const transactions = await repo.listAllTransactions(filter);
    const categories = await repo.listCategories();
    const accounts = await repo.listAccounts({ includeArchived: true });
    // 单次取时间：文件名戳与 JSON exportedAt 必须完全一致
    const exportedAt = deps.nowIso();
    const stamp = dateStamp(exportedAt);

    if (format === "csv") {
      const csv = serializeTransactionsCsv(transactions, categories, accounts);
      return new Response(csv, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="ledger-transactions-${stamp}.csv"`,
        },
      });
    }

    const bundle: ExportJsonBundle = {
      version: "1",
      exportedAt,
      range: { from: from ?? null, to: to ?? null },
      categories,
      accounts,
      classificationRules: await repo.listClassificationRules(),
      transactions,
    };
    return new Response(JSON.stringify(bundle), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="ledger-backup-${stamp}.json"`,
      },
    });
  });

  return app;
}
