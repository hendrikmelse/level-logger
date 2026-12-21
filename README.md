# Level Logger

A public web viewer for a device that continuously records the water level in a sump pump pit, and the API the device logs to.

Live at **https://sump.hendrikmelse.com**. Deployment and server operation are in [deploy/README.md](deploy/README.md).

## What it does

- **Current level** in inches, with how long ago it was measured (and a warning if the device has gone quiet).
- **Interactive chart** over any time span: presets from 1 hour to 30 days, each showing that much time up to the present; drag or Shift + scroll to move through time, and scroll or pinch to zoom (or use the arrow, + and - keys); zooming keeps the time under the pointer in place, or the present if the pointer is past it; everything but dragging and pinching moves with a brief animation. A live view also moves on each second with the same animation. A dashed line marks the present; the chart can be moved until it is about 100 pixels in from the right edge (about 33 on a phone), and trying to go further lights that edge. The page opens there, and the presets and "Back to live" return there. New readings are drawn within about 5 seconds of reaching the server (the page checks for one that often and refetches when there is one). A view that reaches the present follows it, keeping whatever room was left ahead of it, marked "Live" (its dot is green while data is arriving and grey after 5 minutes without any); otherwise the same button reads "Back to live" and returns to the present at the same zoom. Hovering or tapping shows the values at that time, and the tooltip goes away when the pointer is no longer on a reading. A spinner at the top right of the plot marks data still loading. Under the chart are the time span buttons, the Live button and a note of the length of time shown (not counting the room ahead of the present) and the averaging period; below the time ticks, a line marks and names each day (each year on long spans). On a phone held sideways the level and controls move to a column on the left and the chart fills the height. The y axis always covers at least 2 inches, so sensor noise is not magnified. A small "Inches / ADC" switch in the Current level card changes the big number and the chart between inches and raw ADC readings (the page opens in inches); the raw chart keeps every reading in its scale, with a wider minimum span (20 counts), since raw values have no faults to leave off. In inches, buckets whose average is far below the rest (a sensor lifted out of the pit reads thousands of inches below zero) are left off the scale, so they do not flatten the chart: the line runs off the bottom edge and the tooltip still shows the real value. It zooms from 1 minute out to 10 years. The line breaks after 150 seconds without data (or 2.5 buckets, if longer), and a reading cut off on both sides is drawn as a dot. The chart shows about 800 buckets across the visible span, as the average with the min-to-max range shaded behind it, with one span's width extra fetched on each side for panning. History is requested in blocks of 800 buckets aligned to the clock, using a fixed list of bucket widths, so panning and small zooms reuse what was already fetched (finished blocks for 10 minutes) and new readings only refetch the newest block. The server reads raw 1-second data for short spans and per-minute, per-ten-minute or per-hour totals for longer ones.
- **Ingest API** for the logging device: batches of raw ADC readings, timestamped by the server.
- **Calibration history:** raw readings are stored as received and converted to inches at query time, using the calibration that was in force when each reading was taken. Changing the calibration never rewrites history.

## Stack

TypeScript in an npm workspaces monorepo (Node 22+), set up like the owner's flashcards project: Fastify, Drizzle, zod and PostgreSQL on the API; React, Vite, TanStack Query and uPlot on the web; Vitest (API tests run against in-memory PGlite).

```
apps/api/         Fastify API: ingest, device CLI, chart queries (also serves the built web app)
apps/web/         React single-page app
packages/shared/  Types, ingest schemas and the calibration math shared by both
firmware/         ESP32-C3 Super Mini firmware (PlatformIO): samples the sensor, uploads batches (see firmware/README.md)
deploy/           Production runbook (deploy/README.md) and the server-side files
```

## Getting started

```sh
npm install
docker compose up -d db        # Postgres on localhost:5433
cp .env.example .env
npm run db:migrate
npm run device -- create "Sump pit"      # prints the device's API key once
npm run dev                    # API on :3000 and the web app on Vite's dev port
```

No Docker or native Postgres? `npm run dev:db` serves an embedded Postgres (PGlite) on the same port 5433, keeping its data in `.pglite/`. After `db:migrate`, `npm run db:seed-dev` fills it with a week of fake readings (`-- --reset` replaces them).

Scripts: `npm run dev`, `npm test`, `npm run typecheck`, `npm run build`, `npm run db:generate` (after editing `apps/api/src/db/schema.ts`).

## Device CLI

```sh
npm run device -- list
npm run device -- create "Sump pit"
npm run device -- rotate-key 1
npm run device -- calibrations 1
npm run device -- calibrate 1 210 4 640 20 --from 2026-11-01T09:00 --note "new sensor"
npm run device -- calibrate-reciprocal 1 20.916 -4915.548 --from 2018-08-08T08:00Z --note "old Arduino"
```

`calibrate <id> <adc1> <inches1> <adc2> <inches2>` adds a two-point linear calibration that applies from `--from` (default: now) until the next one. A new device starts with a placeholder calibration (0-1023 mapped to 0-40 inches) so the pages work before the sensor is measured. `calibrate-reciprocal <id> <a> <b>` adds a curve `inches = a + b / raw` instead (the old Arduino sensor's shape); it is stored as two points on that curve, with a `kind` of `reciprocal`. On the server, run the same commands through the image (see deploy/README.md).

### Importing the old Arduino's logs

The old logger wrote `MM-DD-YY.TXT` files to an SD card (lines like `22:03:35 1.10`: local standard time, UTC-8, and a height in inches). `import-old` converts those heights back to the raw ADC values they came from (inverting the sketch's formula, see `firmware/old/Level_Sensor.ino`) and stores them as ordinary readings:

```bash
npm run import-old -w @level-logger/api -- parse <dir with the files> old-readings.csv   # writes timestamp,adc lines and prints a report
npm run import-old -w @level-logger/api -- load old-readings.csv --device 1               # stores them, skipping anything at or after the device's earliest reading
```

`load` runs as one transaction and is safe to repeat. Sensor faults (the sensor out of the water reads raw 1 to a few, thousands of inches below zero) are kept; the chart leaves them off its scale. The conversion is exact up to a raw value of about 700 (13.9 in); above that the log's two decimals can be one raw count off. The old logger only wrote a line when the level moved by 0.2 in or more, or after 60 quiet seconds, so the imported history is sparse. The calibration that goes with it must be added separately (`calibrate-reciprocal`, as above).

## Ingest API

`POST /api/ingest` with `Authorization: Bearer <device key>` and a JSON body. The server stamps the newest sample with the time the request arrives and places the others before it, so the device needs no clock. Accepted shapes:

```jsonc
{ "samples": [512, 513, 511], "interval_ms": 1000 }   // oldest first; interval_ms defaults to 1000
{ "readings": [{ "adc": 512, "ago_ms": 2000 }, { "adc": 513, "ago_ms": 0 }] }
{ "adc": 512 }                                        // one reading, taken just now
```

`adc` is an integer from 0 to 65535 (a 10-bit Arduino sends 0-1023); up to 10,800 samples per request. The response is `{"stored": n}`: a sample whose millisecond already holds a reading for that device is dropped. Errors: 401 for a missing or unknown key, 400 for a body that matches no shape.

## Read API (public)

- `GET /api/devices` lists devices (`id`, `name`).
- `GET /api/devices/:id/current` gives the latest reading in inches and its age.
- `GET /api/devices/:id/chart?from=<epoch s>&to=<epoch s>&maxPoints=800` gives `{bucketSeconds, t[], avg[], min[], max[]}` in inches; add `&unit=raw` for the device's raw readings instead (no calibration applied, so nothing is split at a calibration change).
- `GET /api/health` (liveness) and `GET /api/ready` (database reachable).

## Data model

`readings` (device, server timestamp, raw value) is the source of truth; `readings_minute` holds per-minute count/sum/min/max, maintained on ingest, so long chart spans do not scan one row per second. At one reading a second, expect about 31.5 million raw rows a year. Readings are kept forever. `readings_ten_minute` and `readings_hour` hold the same per ten minutes and per hour, for wider spans; database triggers on `readings_minute` keep them (migrations 0002 and 0003), so nothing else has to. A stretch that a calibration changes inside is read from the minute totals.
