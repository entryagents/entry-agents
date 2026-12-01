import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/lib/db/client";

export interface DatabaseTableStatRow {
  tableName: string;
  liveRows: number;
  deadRows: number;
  totalBytes: number;
  totalMb: number;
  tableMb: number;
  indexMb: number;
}

export interface AdminDatabaseTelemetry {
  generatedAt: string;
  totalDatabaseBytes: number;
  totalDatabaseMb: number;
  totalTables: number;
  totalLiveRows: number;
  totalDeadRows: number;
  tables: DatabaseTableStatRow[];
}

export async function getAdminDatabaseTelemetry(): Promise<AdminDatabaseTelemetry> {
  const [dbSizeRows, tableRows] = await Promise.all([
    db
      .execute<{ db_bytes: number }>(
        sql`SELECT pg_database_size(current_database())::bigint AS db_bytes`,
      )
      .then((res) => Array.from(res))
      .catch((): Array<{ db_bytes: number }> => []),

    db
      .execute<{
        table_name: string;
        live_rows: number;
        dead_rows: number;
        total_bytes: number;
        table_bytes: number;
        index_bytes: number;
      }>(sql`
        SELECT
          relname AS table_name,
          coalesce(n_live_tup, 0)::bigint AS live_rows,
          coalesce(n_dead_tup, 0)::bigint AS dead_rows,
          pg_total_relation_size(relid)::bigint AS total_bytes,
          pg_relation_size(relid)::bigint AS table_bytes,
          pg_indexes_size(relid)::bigint AS index_bytes
        FROM pg_stat_user_tables
        ORDER BY pg_total_relation_size(relid) DESC
        LIMIT 20
      `)
      .then((res) => Array.from(res))
      .catch(
        (): Array<{
          table_name: string;
          live_rows: number;
          dead_rows: number;
          total_bytes: number;
          table_bytes: number;
          index_bytes: number;
        }> => [],
      ),
  ]);

  const totalDatabaseBytes = Number(dbSizeRows[0]?.db_bytes) || 0;
  const totalDatabaseMb =
    Math.round((totalDatabaseBytes / (1024 * 1024)) * 100) / 100;

  let totalLiveRows = 0;
  let totalDeadRows = 0;

  const tables: DatabaseTableStatRow[] = tableRows.map((r) => {
    const liveRows = Number(r.live_rows) || 0;
    const deadRows = Number(r.dead_rows) || 0;
    const totalBytes = Number(r.total_bytes) || 0;
    const tableBytes = Number(r.table_bytes) || 0;
    const indexBytes = Number(r.index_bytes) || 0;
    totalLiveRows += liveRows;
    totalDeadRows += deadRows;
    return {
      tableName: String(r.table_name),
      liveRows,
      deadRows,
      totalBytes,
      totalMb: Math.round((totalBytes / (1024 * 1024)) * 100) / 100,
      tableMb: Math.round((tableBytes / (1024 * 1024)) * 100) / 100,
      indexMb: Math.round((indexBytes / (1024 * 1024)) * 100) / 100,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    totalDatabaseBytes,
    totalDatabaseMb,
    totalTables: tables.length,
    totalLiveRows,
    totalDeadRows,
    tables,
  };
}
