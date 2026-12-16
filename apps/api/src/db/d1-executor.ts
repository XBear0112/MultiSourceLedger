import type { SqlExecutor } from "./sql-executor.ts";

/** Cloudflare D1 适配器 */
export function createD1Executor(db: D1Database): SqlExecutor {
  return {
    async all<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      const result = await db.prepare(sql).bind(...params).all<T>();
      return (result.results ?? []) as T[];
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | null> {
      const row = await db.prepare(sql).bind(...params).first<T>();
      return row ?? null;
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<void> {
      await db.prepare(sql).bind(...params).run();
    },
    async exec(sql: string): Promise<void> {
      await db.exec(sql);
    },
  };
}
