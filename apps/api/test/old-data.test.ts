import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inchesFromAdc } from "@level-logger/shared";
import * as schema from "../src/db/schema.js";
import { addCalibration, calibrationAt, calibrationHistory, createDevice } from "../src/devices.js";
import { bulkLoad, type BulkReading } from "../src/bulk-load.js";
import { chartSeries } from "../src/levels.js";
import { OLD_CALIBRATION, oldTimestamp, parseOldFileName, parseOldLine, rawFromOldInches } from "../src/old-data.js";

describe("old log files", () => {
  it("reads file names and lines, and rejects anything else", () => {
    expect(parseOldFileName("08-09-18.TXT")).toEqual({ year: 2018, month: 8, day: 9 });
    expect(parseOldFileName("secrets.h")).toBeNull();
    expect(parseOldFileName("13-01-18.TXT")).toBeNull();
    expect(parseOldLine("22:03:35 1.10")).toEqual({ h: 22, m: 3, s: 35, inches: 1.1 });
    expect(parseOldLine("22:03:35 -0.40\r")).toEqual({ h: 22, m: 3, s: 35, inches: -0.4 });
    expect(parseOldLine("22:03 1.10")).toBeNull();
    expect(parseOldLine("25:00:00 1.10")).toBeNull();
    expect(parseOldLine("")).toBeNull();
  });

  it("stamps lines in fixed UTC-8, whatever the season", () => {
    const time = { h: 22, m: 1, s: 19 };
    expect(oldTimestamp({ year: 2018, month: 8, day: 8 }, time).toISOString()).toBe("2018-08-09T06:01:19.000Z");
    expect(oldTimestamp({ year: 2019, month: 1, day: 8 }, time).toISOString()).toBe("2019-01-09T06:01:19.000Z");
  });

  it("turns logged heights back into the raw values behind them", () => {
    // Heights seen in the real logs.
    for (const [inches, adc] of [[0.77, 244], [0.85, 245], [1.1, 248], [1.25, 250]] as const) {
      expect(rawFromOldInches(inches)?.adc).toBe(adc);
    }
    expect(rawFromOldInches(21)).toBeNull(); // above the curve's asymptote
    expect(rawFromOldInches(-1000)).toBeNull();
    expect(rawFromOldInches(-4894.63)?.adc).toBe(1); // the sensor losing contact: kept, not water
    expect(rawFromOldInches(-1.0e9)).toBeNull();
  });

  it("recovers every raw value exactly where the log's two decimals can tell them apart", () => {
    for (let adc = 180; adc <= 700; adc++) {
      const logged = Number(inchesFromAdc(adc, OLD_CALIBRATION).toFixed(2));
      expect(rawFromOldInches(logged)?.adc).toBe(adc);
    }
  });

  it("is never more than one count out, even where the steps are finer than the log", () => {
    for (let adc = 701; adc <= 1023; adc++) {
      const logged = Number(inchesFromAdc(adc, OLD_CALIBRATION).toFixed(2));
      expect(Math.abs(rawFromOldInches(logged)!.adc - adc)).toBeLessThanOrEqual(1);
    }
  });
});

describe("storing imported readings", () => {
  let pg: PGlite;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let deviceId: number;

  beforeAll(async () => {
    pg = new PGlite();
    db = drizzle(pg, { schema, casing: "snake_case" });
    await migrate(db, { migrationsFolder: "./drizzle" });
    deviceId = (await createDevice(db, "Sump pit")).device.id;
  }, 60_000);
  afterAll(() => pg.close());

  async function* oneBatch(rows: BulkReading[]) {
    yield rows;
  }

  it("keeps per-minute totals, and a second run changes nothing", async () => {
    const t0 = Date.parse("2018-08-09T06:01:00.000Z");
    const samples = [
      { ts: new Date(t0 + 19_000).toISOString(), adc: 244 },
      { ts: new Date(t0 + 40_000).toISOString(), adc: 250 },
      { ts: new Date(t0 + 79_000).toISOString(), adc: 245 },
    ];
    expect(await bulkLoad(db, deviceId, oneBatch(samples))).toBe(3);
    expect(await bulkLoad(db, deviceId, oneBatch(samples))).toBe(0);
    const minutes = await db.select().from(schema.readingsMinute).orderBy(schema.readingsMinute.bucket);
    expect(minutes.map((m) => [m.n, m.sumAdc, m.minAdc, m.maxAdc])).toEqual([
      [2, 494, 244, 250],
      [1, 245, 245, 245],
    ]);
  });

  it("converts old and new readings with the calibration in force at their time", async () => {
    await addCalibration(db, deviceId, { ...OLD_CALIBRATION }, new Date("2018-08-08T08:00:00.000Z"), "old Arduino");
    await addCalibration(db, deviceId, { adc1: 0, inches1: 0, adc2: 1023, inches2: 40 }, new Date("2026-11-12T04:42:00.000Z"), "ESP32 placeholder");
    const history = await calibrationHistory(db, deviceId);
    expect(calibrationAt(history, new Date("2020-01-01T00:00:00Z")).kind).toBe("reciprocal");
    expect(calibrationAt(history, new Date("2026-11-13T00:00:00Z")).kind).toBe("linear");

    const from = new Date("2018-08-09T06:00:00.000Z");
    const series = await chartSeries(db, deviceId, from, new Date(from.getTime() + 120_000), 2);
    // First minute: raw 244 and 250 average to 247, converted with the old curve.
    expect(series.avg[0]).toBeCloseTo(inchesFromAdc(247, OLD_CALIBRATION), 6);
    expect(series.avg[0]).toBeGreaterThan(0.7);
    expect(series.avg[0]).toBeLessThan(1.2);
  });

  it("splits a chart bucket that a new calibration starts inside", async () => {
    // Both readings fall in the ten minutes from 04:40; the ESP32 calibration starts at 04:42.
    await bulkLoad(db, deviceId, oneBatch([
      { ts: "2026-11-12T04:41:00.000Z", adc: 244 },
      { ts: "2026-11-12T04:43:00.000Z", adc: 957 },
    ]));

    const from = new Date("2026-11-12T04:40:00.000Z");
    const series = await chartSeries(db, deviceId, from, new Date(from.getTime() + 600_000), 1);
    expect(series.t).toEqual([from.getTime() / 1000, Date.parse("2026-11-12T04:42:00.000Z") / 1000]);
    expect(series.avg[0]).toBeCloseTo(inchesFromAdc(244, OLD_CALIBRATION), 6);
    expect(series.avg[1]).toBeCloseTo((957 * 40) / 1023, 6);
  });

  it("keeps hourly totals in step, and splits an hour that a calibration changes inside", async () => {
    const hours = () => db.select().from(schema.readingsHour).orderBy(schema.readingsHour.bucket);
    // The readings stored above: three in 2018, and one either side of 04:42 on 2026-11-12.
    expect((await hours()).map((h) => [h.n, h.sumAdc, h.minAdc, h.maxAdc])).toEqual([
      [3, 739, 244, 250],
      [2, 1201, 244, 957],
    ]);

    // A span wide enough for hour-long buckets.
    const from = new Date("2026-11-01T00:00:00.000Z");
    const series = await chartSeries(db, deviceId, from, new Date("2026-12-01T00:00:00.000Z"), 100);
    expect(series.bucketSeconds % 3600).toBe(0);
    expect(series.avg).toHaveLength(2);
    expect(series.avg[0]).toBeCloseTo(inchesFromAdc(244, OLD_CALIBRATION), 6);
    expect(series.avg[1]).toBeCloseTo((957 * 40) / 1023, 6);

    await db.delete(schema.readingsMinute);
    expect(await hours()).toEqual([]);
  });
});
