import { Hono } from "hono";
import { previewIngestDraftsWithRepository } from "@ledger/core";
import type { Env } from "../index.ts";
import { isPlainObject, validateBatchDrafts, type RouteDeps } from "./shared.ts";

export function createIngestExtraRoutes(deps: RouteDeps) {
  const app = new Hono<{ Bindings: Env }>();

  app.post("/api/ingest/preview", async (c) => {
    const repo = deps.resolveRepository(c);
    if (!repo) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await deps.resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    let parsedBody: unknown;
    try {
      parsedBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }
    if (!isPlainObject(parsedBody)) {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const validation = validateBatchDrafts(parsedBody);
    if (!validation.ok) {
      return c.json({ ok: false, error: validation.error }, 400);
    }

    const preview = await previewIngestDraftsWithRepository(repo, validation.drafts);
    return c.json({ ok: true, stats: preview.stats, items: preview.items });
  });

  app.get("/api/import-batches", async (c) => {
    const repo = deps.resolveRepository(c);
    if (!repo || !repo.listImportBatches) {
      return c.json({ ok: false, error: "Server database is not configured" }, 503);
    }
    const session = await deps.resolveSession(c, repo);
    if (!session) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    let limit = 50;
    const rawLimit = c.req.query("limit");
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        return c.json({ ok: false, error: "limit must be an integer in 1..100" }, 400);
      }
      limit = parsed;
    }

    const items = await repo.listImportBatches(limit);
    return c.json({ ok: true, items });
  });

  return app;
}
