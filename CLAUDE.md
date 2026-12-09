# Working in this repo

Level Logger: a public web viewer for a device that records the water level in a sump pump pit, plus an ingest API the device logs to. Live at **sump.hendrikmelse.com**. The owner is Hendrik (GitHub `hendrikmelse`, repo `hendrikmelse/level-logger`, public). The repo is public, so never commit the production server's address, credentials, API keys or anything from `.env`.

This project is deliberately set up like the owner's `flashcards` project (same VPS, same shared Caddy and Postgres, same CI/GHCR/`deploy.sh` flow, same TypeScript monorepo layout: Fastify + Drizzle + zod API, React + Vite web, `packages/shared`). When in doubt about a convention, look at the flashcards repo (`../flashcards` locally, `hendrikmelse/flashcards` on GitHub), especially its `CLAUDE.md` and `deploy/README.md`.

## How to work with the owner

Same habits as flashcards (see its CLAUDE.md for the reasoning):

- Edit in the owner's own checkout, not a worktree. The default branch here is `master` (the owner chose to keep it; do not rename it). Work on a branch, never push to or merge into `master`; the owner merges PRs themselves.
- Tests and typecheck only at commit time, not after small edits (say they were not run). Still add or update tests alongside a change.
- Commit and push only when asked. Opening a PR is outward-facing: only when asked.
- Commit messages and PR bodies end with the attribution lines the session's system reminder gives.
- **Keep the README current as you change things** (features, scripts, API, setup, deploy steps), in the same change that alters them. `deploy/README.md` likewise for anything about the server.
- Anything worth remembering about the project goes in this repo (this file, README, `deploy/README.md`), not in local memory, because the owner works from several machines.

## Decisions so far (2026-10-27)

- **One device for now, built to extend.** Model devices as rows (id, name, API key hash, calibration) from the start; readings reference a device. No multi-user UI yet.
- **Sampling:** the device samples once per second and posts batches roughly once a minute. Batch size and cadence must not be hardcoded anywhere.
- **Reading = raw ADC value** (0-4095 on the current ESP32-C3). Conversion to inches happens on the server, via per-device calibration stored server-side (so it can change without reflashing, and old raw data can be re-interpreted). Store raw values only; derive inches at query time.
- **Server timestamps the data.** The device may have an RTC but the server is the clock. A batch is stamped from its arrival time, with each sample positioned by its offset within the batch. The ingest endpoint should stay flexible about payload shape because the device may later become a Raspberry Pi or similar.
- **Transport:** HTTPS over WiFi, with the firmware verifying the server certificate.
- **Device hardware (2026-11-10):** an ESP32-C3 Super Mini over WiFi (so TLS is fine), firmware in `firmware/` (PlatformIO). It sends `readings` with `ago_ms` and buffers in RAM while offline. Its ADC is 12-bit (0-4095), so the placeholder 0-1023 calibration is wrong for it until real calibration points are set. The sensor is a resistor divider on GPIO0, fed from 3V3.
- **Firmware status (2026-11-11):** `firmware/` (PlatformIO; on Windows use `python -m platformio` if `pio` is not on PATH) builds and runs on the ESP32-C3 (merged to `master` 2026-12-08; see `firmware/README.md` for behavior, LED codes, pins). `secrets.h` is gitignored and per machine: copy `include/secrets.h.example` (it already contains the ISRG Root X1 CA) and fill in WiFi and the device key. Device 1's key was rotated on production on 2026-11-11; the key lives only in the owner's `secrets.h` (rotate again, see `deploy/README.md`, if it is lost).
- **Device in place and reporting (checked 2026-12-08):** after being moved to the pit on 2026-11-11 the device at first sent nothing. It has reported with no gap over 10 minutes since 2026-11-12 04:18 UTC (about 2.3 million readings by 2026-12-08). The cause of the early silence is not recorded here.
- **Calibration is a known gap:** the old Arduino conversion was non-linear, `height = 20.916 - 4916/raw` for a 10-bit ADC (see `firmware/old/Level_Sensor.ino`), but server calibration is two-point linear and the C3 ADC is 12-bit and non-linear itself. Either add a non-linear calibration type server-side (leaning this way; raw stays the source of truth) or fit a line over the working range with `device calibrate`. Production still has the placeholder calibration.
- **Checking the server by hand:** `ssh deploy@sump.hendrikmelse.com`, then in `/srv/level-logger` run compose with `IMAGE="$(cat current-image)"` set (compose refuses without it). If a machine does not have the host key for that name, the same server may be known to it as the flashcards hostname. API logs: `docker logs level-logger-api | grep ingest`; Caddy: `docker logs caddy`. Public `GET /api/devices/1/current` shows the latest reading and its age.
- **Viewer is public, read-only, no accounts.** Views: current level, and an interactive chart over any time span (zoom/pan, server-side downsampling so a year of 1 Hz data stays fast).
- **Retention: keep everything forever.** At 1 reading/second that is about 31.5 million rows a year. Revisit rollups/compression only if size becomes a real problem.
- **Calibrations are append-only history.** Each calibration (two raw/inch points) applies from its `effective_from` until the next one starts; old ones are never edited or deleted, and each reading converts with the calibration in force at its own time. New devices start with a placeholder calibration (0-1023 mapped to 0-40 in) until real measurements exist. Chart buckets use the calibration at the bucket start.
- **Admin is CLI-only for now** (`npm run device -- ...`, or `node apps/api/dist/device.js` on the server). A web admin page is wanted eventually, not yet.
- **No alerts for now** (high level, device silent); possibly later. Pump-cycle detection is also not built.
- **Dev database:** this machine has no Docker or Postgres, so local development uses `npm run dev:db` (PGlite served on port 5433), filled with `npm run db:seed-dev` or with a copy of production data.
- **Production (live since 2026-10-27):** deployed by CI on every push to `master`. The first commit went straight to `master` (a one-time exception, since there was nothing to open a PR against); after that, use branches and PRs. Device 1 ("Sump pit") is logging to the server (real Postgres 17) but is still on the placeholder calibration, so the inches shown are not real; the real calibration is still to do.
- **Known limits:** the ingest payload accepts no device-supplied timestamps (server time only). Retried batches after a lost response will be stored twice (different arrival times); add an idempotency key if that matters.
- **Deployment:** `sump.hendrikmelse.com`, one image built by CI and pushed to GHCR, a block in the shared Caddyfile, a database and role in the shared Postgres.
