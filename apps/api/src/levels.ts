import { desc, eq, sql, type SQL } from "drizzle-orm";
import { inchesFromAdc, isDecreasing, type ChartSeries, type CurrentLevel } from "@level-logger/shared";
import { calibrationAt, calibrationHistory } from "./devices.js";
import { devices, readings } from "./db/schema.js";
import type { Db } from "./db/types.js";

export async function currentLevel(db: Db, deviceId: number, now: Date): Promise<CurrentLevel | null> {
  const [device] = await db.select().from(devices).where(eq(devices.id, deviceId));
  if (!device) return null;
  const info = { id: device.id, name: device.name };

  const [latest] = await db
    .select()
    .from(readings)
    .where(eq(readings.deviceId, deviceId))
    .orderBy(desc(readings.ts))
    .limit(1);
  if (!latest) return { device: info, reading: null };

  const cal = calibrationAt(await calibrationHistory(db, deviceId), latest.ts);
  return {
    device: info,
    reading: {
      at: latest.ts.toISOString(),
      adc: latest.adc,
      inches: inchesFromAdc(latest.adc, cal),
      ageSeconds: Math.max(0, Math.round((now.getTime() - latest.ts.getTime()) / 1000)),
    },
  };
}

type BucketRow = { t: string; period: number; first: string; n: string; sum: string; min: number; max: number };

/**
 * Levels between `from` and `to` in at most about `maxPoints` buckets. Short spans read the raw
 * readings; once the buckets would be a minute or wider totals are used instead: per minute, from ten
 * minutes up per ten minutes, and from an hour up per hour.
 * A bucket that a new calibration starts inside is split there, so that every point is converted with
 * the calibration its readings were taken under; the later part is placed at the moment of the change.
 * With `raw`, the values are the device's raw readings instead: no calibration applies, so nothing is split.
 */
export async function chartSeries(
  db: Db,
  deviceId: number,
  from: Date,
  to: Date,
  maxPoints: number,
  raw = false,
): Promise<ChartSeries> {
  const spanSeconds = Math.max(1, (to.getTime() - from.getTime()) / 1000);
  const wanted = Math.max(1, Math.ceil(spanSeconds / maxPoints));
  // Raw readings come about once a second, so a one-second bucket is the finest there is. From a
  // minute up, whole minutes are the unit the totals are kept in.
  const useTotals = wanted >= 60;
  const unit = wanted >= 3600 ? 3600 : wanted >= 600 ? 600 : useTotals ? 60 : 1;
  const bucketSeconds = Math.ceil(wanted / unit) * unit;

  const history = await calibrationHistory(db, deviceId);
  // How many calibration changes a row is past: groups the two sides of a change separately.
  const changes = (raw ? [] : history.slice(1)).map((p) => p.effectiveFrom.toISOString());
  const period = (column: SQL) =>
    changes.length === 0
      ? sql`0`
      : sql.join(
          changes.map((at) => sql`(${column} >= ${at}::timestamptz)::int`),
          sql` + `,
        );

  const range = sql`device_id = ${deviceId} and bucket >= ${from.toISOString()} and bucket < ${to.toISOString()}`;
  let totals = sql`select * from readings_minute where ${range}`;
  if (unit >= 600) {
    const table = unit === 3600 ? sql`readings_hour` : sql`readings_ten_minute`;
    // A total that a calibration changes inside cannot be split, so those stretches are read by the minute.
    const unitMs = unit * 1000;
    const split = [...new Set(changes.map((at) => Math.floor(Date.parse(at) / unitMs) * unitMs))];
    const inside = (ms: number) =>
      sql`(bucket >= ${new Date(ms).toISOString()}::timestamptz and bucket < ${new Date(ms + unitMs).toISOString()}::timestamptz)`;
    const anySplit = sql.join(split.map(inside), sql` or `);
    totals =
      split.length === 0
        ? sql`select * from ${table} where ${range}`
        : sql`select * from ${table} where ${range} and not (${anySplit})
              union all
              select * from readings_minute where ${range} and (${anySplit})`;
  }

  const result = useTotals
    ? await db.execute<BucketRow>(sql`
        select floor(extract(epoch from bucket) / ${bucketSeconds})::bigint * ${bucketSeconds} as t,
               ${period(sql`bucket`)} as period, min(extract(epoch from bucket)) as first,
               sum(n) as n, sum(sum_adc) as sum, min(min_adc) as min, max(max_adc) as max
        from (${totals}) as totals
        group by 1, 2 order by 1, 2`)
    : await db.execute<BucketRow>(sql`
        select floor(extract(epoch from ts) / ${bucketSeconds})::bigint * ${bucketSeconds} as t,
               ${period(sql`ts`)} as period, min(extract(epoch from ts)) as first,
               count(*) as n, sum(adc) as sum, min(adc) as min, max(adc) as max
        from readings
        where device_id = ${deviceId} and ts >= ${from.toISOString()} and ts < ${to.toISOString()}
        group by 1, 2 order by 1, 2`);
  // postgres-js returns the rows as an array, PGlite wraps them in { rows }.
  const rows: BucketRow[] = Array.isArray(result) ? result : (result as { rows: BucketRow[] }).rows;

  const series: ChartSeries = { bucketSeconds, t: [], avg: [], min: [], max: [] };
  for (const r of rows) {
    if (raw) {
      series.t.push(Number(r.t));
      series.avg.push(Number(r.sum) / Number(r.n));
      series.min.push(Number(r.min));
      series.max.push(Number(r.max));
      continue;
    }
    const changedAt = history[Number(r.period)]?.effectiveFrom.getTime() ?? 0;
    const t = Math.max(Number(r.t), Math.floor(changedAt / 1000));
    // The first reading (or minute) of the group says which calibration the whole group is under.
    const cal = calibrationAt(history, new Date(Number(r.first) * 1000));
    const lo = inchesFromAdc(Number(r.min), cal);
    const hi = inchesFromAdc(Number(r.max), cal);
    // A falling calibration turns the lowest raw reading into the highest level.
    const falling = isDecreasing(cal);
    series.t.push(t);
    series.avg.push(inchesFromAdc(Number(r.sum) / Number(r.n), cal));
    series.min.push(falling ? hi : lo);
    series.max.push(falling ? lo : hi);
  }
  return series;
}
