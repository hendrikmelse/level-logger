// Brings the old Arduino logger's SD card files into the database as raw readings.
//
//   import-old parse <dir> <out.csv> [--max-files <n>]
//       Reads the MM-DD-YY.TXT files in <dir>, converts each logged height back to the raw ADC value
//       it came from, and writes `timestamp,adc` lines to <out.csv>. Needs no database. Prints a report.
//   import-old load <file.csv> --device <id> [--before <ISO time>]
//       Stores those readings for a device, with the per-minute totals. Readings at or after --before
//       (default: the device's earliest existing reading) are skipped so nothing overlaps live data.
//       All one transaction, and safe to run again: readings already stored are skipped.
//
// The device's calibrations are separate: see deploy/README.md for the commands that go with this.
import { createReadStream, createWriteStream, readdirSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { asc, eq } from "drizzle-orm";
import { bulkLoad, type BulkReading } from "../bulk-load.js";
import { oldTimestamp, parseOldFileName, parseOldLine, rawFromOldInches } from "../old-data.js";

const CHUNK = 100_000;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined) fail(`${name} needs a value`);
  args.splice(i, 2);
  return value;
}

async function parse(args: string[]) {
  const maxFiles = option(args, "--max-files");
  const [dir, out] = args;
  if (!dir || !out) fail("Usage: import-old parse <dir> <out.csv> [--max-files <n>]");

  const files = readdirSync(dir)
    .flatMap((name) => {
      const date = parseOldFileName(name);
      return date ? [{ name, date }] : [];
    })
    .sort((a, b) => oldTimestamp(a.date, { h: 0, m: 0, s: 0 }).getTime() - oldTimestamp(b.date, { h: 0, m: 0, s: 0 }).getTime())
    .slice(0, maxFiles === undefined ? undefined : Number(maxFiles));

  const csv = createWriteStream(out);
  let lines = 0;
  let written = 0;
  let badLines = 0;
  let outOfRange = 0;
  let worstError = 0;
  let outOfOrder = 0;
  let first: Date | null = null;
  let last: Date | null = null;
  const days = new Set<string>();

  for (const file of files) {
    const rl = createInterface({ input: createReadStream(join(dir, file.name)), crlfDelay: Infinity });
    for await (const line of rl) {
      if (line.trim() === "") continue;
      lines++;
      const parsed = parseOldLine(line);
      if (!parsed) {
        badLines++;
        if (badLines <= 10) console.warn(`Skipping unreadable line in ${file.name}: ${JSON.stringify(line)}`);
        continue;
      }
      const raw = rawFromOldInches(parsed.inches);
      if (!raw) {
        outOfRange++;
        if (outOfRange <= 10) console.warn(`Skipping ${file.name} line ${JSON.stringify(line)}: no valid raw reading gives that height`);
        continue;
      }
      const ts = oldTimestamp(file.date, parsed);
      if (last && ts.getTime() <= last.getTime()) outOfOrder++;
      first ??= ts;
      if (!last || ts > last) last = ts;
      worstError = Math.max(worstError, raw.error);
      days.add(ts.toISOString().slice(0, 10));
      if (!csv.write(`${ts.toISOString()},${raw.adc}\n`)) await once(csv, "drain");
      written++;
    }
  }
  csv.end();
  await once(csv, "finish");

  console.log(`Files read: ${files.length}`);
  console.log(`Lines: ${lines}; readings written: ${written}; unreadable: ${badLines}; no valid raw value: ${outOfRange}`);
  console.log(`Lines not later than the one before (clock steps back or repeats): ${outOfOrder}`);
  console.log(`Worst conversion error after rounding to a whole raw value: ${worstError.toFixed(4)} in (rounding of the log is 0.005)`);
  console.log(`Range (UTC): ${first?.toISOString()} to ${last?.toISOString()}; ${days.size} distinct days have data`);
  if (first && last) {
    const gaps: string[] = [];
    const sorted = [...days].sort();
    for (let i = 1; i < sorted.length; i++) {
      const gap = (Date.parse(sorted[i]!) - Date.parse(sorted[i - 1]!)) / 86_400_000 - 1;
      if (gap >= 1) gaps.push(`${gap} day(s) missing after ${sorted[i - 1]}`);
    }
    console.log(gaps.length ? `Days with no data:\n  ${gaps.join("\n  ")}` : "No missing days.");
  }
}

async function load(args: string[]) {
  const before = option(args, "--before");
  const deviceArg = option(args, "--device");
  const [file] = args;
  if (!file || !deviceArg) fail("Usage: import-old load <file.csv> --device <id> [--before <ISO time>]");
  const deviceId = Number(deviceArg);
  if (!Number.isInteger(deviceId) || deviceId <= 0) fail("--device must be a positive whole number");

  // Loaded here so that `parse` works without a database configured.
  const { db, sql } = await import("./client.js");
  const { devices, readings } = await import("./schema.js");
  try {
    const [device] = await db.select().from(devices).where(eq(devices.id, deviceId));
    if (!device) fail("No such device");

    let limit: Date | null = before ? new Date(before) : null;
    if (limit && Number.isNaN(limit.getTime())) fail("--before is not a valid date");
    if (!limit) {
      const [earliest] = await db
        .select({ ts: readings.ts })
        .from(readings)
        .where(eq(readings.deviceId, deviceId))
        .orderBy(asc(readings.ts))
        .limit(1);
      limit = earliest?.ts ?? null;
    }
    console.log(limit ? `Skipping readings at or after ${limit.toISOString()}.` : "The device has no readings yet; nothing is skipped.");

    const started = Date.now();
    const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
    let read = 0;
    let skipped = 0;
    async function* batches() {
      let batch: BulkReading[] = [];
      const rl = createInterface({ input: createReadStream(file!), crlfDelay: Infinity });
      for await (const line of rl) {
        if (line.trim() === "") continue;
        const [iso = "", adc] = line.split(",");
        const ts = Date.parse(iso);
        if (Number.isNaN(ts) || !/^\d+$/.test(adc ?? "")) fail(`Unreadable line: ${JSON.stringify(line)}`);
        read++;
        if (limit && ts >= limit.getTime()) {
          skipped++;
          continue;
        }
        batch.push({ ts: new Date(ts).toISOString(), adc: Number(adc) });
        if (batch.length >= CHUNK) {
          yield batch;
          batch = [];
          if (read % (CHUNK * 10) < CHUNK) console.log(`${elapsed()}: ${read} read`);
        }
      }
      yield batch;
      console.log(`${elapsed()}: all ${read} read; storing them and the per-minute totals...`);
    }
    const stored = await bulkLoad(db, deviceId, batches());
    console.log(`Done in ${elapsed()}. Read ${read}; stored ${stored}; already there ${read - skipped - stored}; skipped as too late ${skipped}.`);
  } finally {
    await sql.end();
  }
}

const [command, ...rest] = process.argv.slice(2);
if (command === "parse") await parse(rest);
else if (command === "load") await load(rest);
else fail("Usage: import-old parse <dir> <out.csv> | import-old load <file.csv> --device <id>");
