/**
 * 最小 SQL 执行器接缝：D1 与本地 SQLite 适配器共用，
 * 使 SqlLedgerRepository 与具体数据库实现完全解耦。
 */
export interface SqlExecutor {
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  first<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T | null>;
  run(sql: string, params?: readonly unknown[]): Promise<void>;
  exec(sql: string): Promise<void>;
}
