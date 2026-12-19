// Loading millions of historic readings at once. Ingest works a batch at a time and updates each
// per-minute total on its own, which is right for a device but far too slow for years of logs. Here the
// readings go into a temporary table in large arrays, and one statement then stores the new ones and
// adds them to the per-minute totals. It is all one transaction, so a load either lands whole or not at all.
import { sql } from "drizzle-orm";
import type { Db } from "./db/types.js";

export interface BulkReading {
  /** ISO 8601 with a zone, as in the CSV `import-old parse` writes. */
  ts: string;
  adc: number;
}

/**
 * Stores `batches` of readings for a device and keeps the per-minute totals in step. Readings already
 * stored (same millisecond) are skipped and not counted again, so running the same load twice is
 * harmless. Returns how many readings were new.
 */
export async function bulkLoad(db: Db, deviceId: number, batches: AsyncIterable<BulkReading[]>): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`create temporary table bulk_staging (ts timestamptz(3) not null, adc integer not null) on commit drop`);
    for await (const batch of batches) {
      if (batch.length === 0) continue;
      // One array literal per column: two parameters however many rows there are.
      const ts = `{${batch.map((r) => r.ts).join(",")}}`;
      const adc = `{${batch.map((r) => r.adc).join(",")}}`;
      await tx.execute(sql`insert into bulk_staging select * from unnest(${ts}::timestamptz[], ${adc}::integer[])`);
    }
    const result = await tx.execute<{ n: string }>(sql`
      with inserted as (
        insert into readings (device_id, ts, adc)
        select ${deviceId}::integer, ts, adc from bulk_staging
        on conflict do nothing
        returning ts, adc
      ), totals as (
        insert into readings_minute as m (device_id, bucket, n, sum_adc, min_adc, max_adc)
        select ${deviceId}::integer, date_trunc('minute', ts), count(*), sum(adc), min(adc), max(adc)
        from inserted group by 2
        on conflict (device_id, bucket) do update set
          n = m.n + excluded.n,
          sum_adc = m.sum_adc + excluded.sum_adc,
          min_adc = least(m.min_adc, excluded.min_adc),
          max_adc = greatest(m.max_adc, excluded.max_adc)
      )
      select count(*) as n from inserted`);
    // postgres-js returns the rows as an array, PGlite wraps them in { rows }.
    const rows = Array.isArray(result) ? result : (result as { rows: { n: string }[] }).rows;
    return Number(rows[0]!.n);
  });
}
