import { Hono } from "hono";
import {
  computeAnalyticsReport,
  computePreviousRange,
  type AnalyticsGranularity,
} from "@ledger/core";
import type { Env } from "../index.ts";
import type { RouteDeps } from "./shared.ts";

const MAX_SPAN_DAYS = 1830;
const DEFAULT_TZ_OFFSET_MINUTES = 480;

export function createAnalyticsRoutes(deps: RouteDeps) {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/api/analytics", async (c) => {
    const repo = deps.resolveRepository(c);
    if (!repo || !repo.listAllTransactions) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await deps.resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    const query = c.req.query();
    const from = query.from;
    const to = query.to;
    if (!from || !to) {
      return c.json({ ok: false, error: "from and to are required ISO-8601 timestamps" }, 400);
    }
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
      return c.json({ ok: false, error: "from and to must be valid ISO-8601 timestamps" }, 400);
    }
    if (toMs < fromMs) {
      return c.json({ ok: false, error: "to must be >= from" }, 400);
    }
    const spanDays = (toMs - fromMs) / 86_400_000;
    if (spanDays > MAX_SPAN_DAYS) {
      return c.json({ ok: false, error: `range must not exceed ${MAX_SPAN_DAYS} days` }, 400);
    }

    let granularity: AnalyticsGranularity;
    const rawGranularity = query.granularity;
    if (rawGranularity === undefined) {
      granularity = spanDays <= 62 ? "day" : "month";
    } else if (rawGranularity === "day" || rawGranularity === "month") {
      granularity = rawGranularity;
    } else {
      return c.json({ ok: false, error: "granularity must be 'day' | 'month'" }, 400);
    }

    let tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES;
    if (query.tzOffsetMinutes !== undefined) {
      const parsed = Number(query.tzOffsetMinutes);
      if (!Number.isInteger(parsed) || parsed < -720 || parsed > 840) {
        return c.json({ ok: false, error: "tzOffsetMinutes must be an integer in -720..840" }, 400);
      }
      tzOffsetMinutes = parsed;
    }

    const previous = computePreviousRange(from, to);
    const [transactions, previousTransactions, categories] = await Promise.all([
      repo.listAllTransactions({ from, to }),
      repo.listAllTransactions({ from: previous.from, to: previous.to }),
      repo.listCategories ? repo.listCategories() : Promise.resolve([]),
    ]);

    const report = computeAnalyticsReport({
      from,
      to,
      granularity,
      tzOffsetMinutes,
      transactions,
      previousTransactions,
      categories,
    });

    return c.json({ ok: true, report });
  });

  return app;
}
