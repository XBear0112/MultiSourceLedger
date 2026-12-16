import type { SqlExecutor } from "./sql-executor.ts";

/**
 * node:sqlite 的最小鸭子接口（DatabaseSync 的 prepare / exec 子集）。
 * 刻意不 import "node:sqlite"：apps/api/src 必须保持零 node:* 依赖，
 * 否则 @cloudflare/workers-types 类型检查与 wrangler 打包都会失败。
 */
export interface SqliteStatementLike {
  all(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

export interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike;
  exec(sql: string): unknown;
}

/** 本地 / 测试用 SQLite 适配器（由调用方传入 DatabaseSync 实例） */
export function createSqliteExecutor(db: SqliteDatabaseLike): SqlExecutor {
  return {
    async all<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      const rows = db.prepare(sql).all(...params);
      return Array.isArray(rows) ? (rows as T[]) : [];
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | null> {
      const row = db.prepare(sql).get(...params);
      return (row ?? null) as T | null;
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<void> {
      db.prepare(sql).run(...params);
    },
    async exec(sql: string): Promise<void> {
      db.exec(sql);
    },
  };
}
