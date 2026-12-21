import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChartSeries } from "@level-logger/shared";
import { fetchChart, fetchCurrent, fetchDevices, type Unit } from "./api";
import { joinSeries } from "./gaps";
import { LevelChart } from "./LevelChart";
import { blocksFor, BLOCK_BUCKETS, formatDuration, rangeFor, viewOf, type Range, type View } from "./view";

const PRESETS = [
  { count: 1, unit: "hr", name: "1 hour", seconds: 3600 },
  { count: 6, unit: "hr", name: "6 hours", seconds: 6 * 3600 },
  { count: 24, unit: "hr", name: "24 hours", seconds: 86_400 },
  { count: 7, unit: "days", name: "7 days", seconds: 7 * 86_400 },
  { count: 30, unit: "days", name: "30 days", seconds: 30 * 86_400 },
];

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** The current time, refreshed every second. */
function useNow(): number {
  const [now, setNow] = useState(nowSeconds);
  useEffect(() => {
    let timer = 0;
    // Timed to just after each second begins, so that every step is one second, evenly spaced: a live
    // chart moves by these.
    const tick = () => {
      setNow(nowSeconds());
      timer = window.setTimeout(tick, 1005 - (Date.now() % 1000));
    };
    tick();
    return () => clearTimeout(timer);
  }, []);
  return now;
}

/** A value that is passed on only once it has stopped changing. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  const key = JSON.stringify(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [key, ms]);
  return settled;
}

function formatAge(seconds: number): string {
  if (seconds < 90) return `${seconds} s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86_400)} days ago`;
}

function formatBucket(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 2 * 86_400) return `${Number((seconds / 3600).toFixed(1))} h`;
  return `${Number((seconds / 86_400).toFixed(1))} days`;
}

export function App() {
  const devices = useQuery({ queryKey: ["devices"], queryFn: fetchDevices });
  // One device for now; the API already supports several.
  const device = devices.data?.[0];
  // Whether levels are shown as inches or as the device's raw readings.
  const [unit, setUnit] = useState<Unit>("inches");

  return (
    <main>
      {devices.isError && <p className="problem">Could not reach the server.</p>}
      {devices.data && devices.data.length === 0 && <p>No device has been set up yet.</p>}
      {device && (
        <>
          <Current id={device.id} unit={unit} onUnitChange={setUnit} />
          <History id={device.id} unit={unit} />
        </>
      )}
    </main>
  );
}

/** The device reports about once a minute, so a quiet spell of a few minutes is normal. */
const STALE_SECONDS = 300;

/** How often the chart is refetched even though no new reading has arrived. */
const IDLE_REFRESH_MS = 5 * 60_000;

/** How long a finished block of history is reused. Not forever: a late batch or a new calibration can change it. */
const BLOCK_REUSE_MS = 10 * 60_000;

/**
 * The history behind a view, fetched in blocks that are kept and reused. Until all of a view's blocks
 * have arrived, the previous data stays up (`isPlaceholder`).
 */
function useHistory(id: number, range: Range, maxAhead: number, unit: Unit) {
  const client = useQueryClient();
  const now = nowSeconds();
  const blocks = blocksFor(viewOf(range, now, maxAhead), now);
  const results = useQueries({
    queries: blocks.map((b) => {
      // The block still being filled is the only one that needs watching.
      const open = b.to > now;
      return {
        queryKey: ["chart", id, unit, b.bucketSeconds, b.from],
        queryFn: () => fetchChart(id, b.from, b.to, BLOCK_BUCKETS, unit),
        staleTime: open ? 0 : BLOCK_REUSE_MS,
        gcTime: 3 * BLOCK_REUSE_MS,
        refetchInterval: open ? IDLE_REFRESH_MS : (false as const),
      };
    }),
  });
  const complete = results.every((r) => r.data);
  const last = useRef<{ id: number; unit: Unit; series: ChartSeries }>(undefined);
  // Joined again only when a block changes, so the chart is not redrawn for nothing.
  const version = results.map((r) => r.dataUpdatedAt).join();
  const joined = useMemo(
    () => (complete ? joinSeries(results.map((r) => r.data!)) : undefined),
    [complete, version, id, unit, blocks[0]!.bucketSeconds, blocks[0]!.from],
  );
  if (joined) last.current = { id, unit, series: joined };
  return {
    // The other unit's data would be drawn on the wrong scale, so it is not kept up meanwhile.
    data: joined ?? (last.current?.id === id && last.current.unit === unit ? last.current.series : undefined),
    isError: results.some((r) => r.isError),
    isFetching: results.some((r) => r.isFetching),
    isPlaceholder: !complete,
    /** Fetches again the block that the present is in. */
    refresh: () => {
      const b = blocks.at(-1)!;
      if (b.to > nowSeconds()) void client.invalidateQueries({ queryKey: ["chart", id, unit, b.bucketSeconds, b.from] });
    },
  };
}

/** The latest reading, shared by everything that shows it. */
function useCurrent(id: number) {
  return useQuery({
    queryKey: ["current", id],
    queryFn: () => fetchCurrent(id),
    refetchInterval: 5000,
  });
}

/** The age in seconds of the latest reading, counting up between checks with the server. */
function useAge(id: number): number | undefined {
  const { data, dataUpdatedAt } = useCurrent(id);
  const reading = data?.reading;
  // When the reading was taken, by this browser's clock. Worked out once per reading, so that the
  // server's rounding cannot make the count stutter.
  const takenAt = useMemo(() => (reading ? dataUpdatedAt - reading.ageSeconds * 1000 : undefined), [reading?.at]);
  const age = () => (takenAt === undefined ? undefined : Math.max(0, Math.floor((Date.now() - takenAt) / 1000)));
  // Checked more often than once a second so that each step lands on time.
  const [, setShown] = useState(age);
  useEffect(() => {
    const timer = setInterval(() => setShown(age()), 200);
    return () => clearInterval(timer);
  }, [takenAt]);
  return age();
}

/** Calls `onNew` each time a newer reading than before turns up. */
function useNewReading(id: number, onNew: () => void) {
  const at = useCurrent(id).data?.reading?.at;
  const seen = useRef(at);
  useEffect(() => {
    // The first one seen is not news: whatever else is on the page was fetched along with it.
    if (seen.current !== undefined && at !== seen.current) onNew();
    seen.current = at;
  }, [at]);
}

function Current({ id, unit, onUnitChange }: { id: number; unit: Unit; onUnitChange: (unit: Unit) => void }) {
  const { data, isError } = useCurrent(id);
  const age = useAge(id);
  if (!data)
    return (
      <p className={isError ? "current-message problem" : "current-message muted"}>
        {isError ? "Could not load the current level." : "Loading…"}
      </p>
    );
  if (!data.reading) return <p className="current-message">No readings yet.</p>;
  const { inches, adc, at } = data.reading;
  const ageSeconds = age ?? data.reading.ageSeconds;
  const stale = ageSeconds > STALE_SECONDS;
  return (
    <section className="card current" aria-labelledby="current-level">
      <div>
        <div className="value">
          {unit === "raw" ? adc : inches.toFixed(1)}
          <span className="unit">{unit === "raw" ? " ADC" : " in"}</span>
        </div>
        <h2 id="current-level">Current level</h2>
      </div>
      <div className="current-side">
        <UnitToggle unit={unit} onChange={onUnitChange} />
        <div className={stale ? "age stale" : "age muted"} title={new Date(at).toLocaleString()}>
          <span className="dot" aria-hidden="true" />
          {stale ? "No new data. Last reading " : "Updated "}
          {formatAge(ageSeconds)}
          {isError && " · cannot reach the server"}
        </div>
      </div>
    </section>
  );
}

/** The time span buttons, with one highlight that slides to whichever is chosen. */
function Presets({ selected, onSelect }: { selected: number | null; onSelect: (seconds: number) => void }) {
  const track = useRef<HTMLDivElement>(null);
  const [mark, setMark] = useState({ left: 0, top: 0, width: 0, height: 0, shown: false, slide: false });

  // Off until the page has been drawn once, so that nothing animates as it loads.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  useLayoutEffect(() => {
    const el = track.current!;
    const place = () => {
      const chosen = el.querySelector<HTMLElement>('[aria-pressed="true"]');
      setMark((was) =>
        chosen
          ? // Slides from one button to another, but appears in place when none was chosen before.
            {
              left: chosen.offsetLeft,
              top: chosen.offsetTop,
              width: chosen.offsetWidth,
              height: chosen.offsetHeight,
              shown: true,
              slide: was.shown,
            }
          : { ...was, shown: false, slide: false },
      );
    };
    place();
    // The buttons change size and arrangement with the window.
    const size = () => `${el.offsetWidth}x${el.offsetHeight}`;
    let last = size();
    const resize = new ResizeObserver(() => {
      if (size() === last) return;
      last = size();
      place();
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, [selected]);

  return (
    <div ref={track} className="presets" role="group" aria-label="Time span">
      <span
        className={["highlight", ready && "ready", ready && mark.slide && "slide"].filter(Boolean).join(" ")}
        style={{
          transform: `translate(${mark.left}px, ${mark.top}px)`,
          width: mark.width,
          height: mark.height,
          opacity: mark.shown ? 1 : 0,
        }}
        aria-hidden="true"
      />
      {PRESETS.map((p) => (
        <button
          key={p.name}
          type="button"
          title={`Last ${p.name}`}
          aria-label={`Last ${p.name}`}
          aria-pressed={selected === p.seconds}
          onClick={() => onSelect(p.seconds)}
        >
          <strong>{p.count}</strong>
          <small>{p.unit}</small>
        </button>
      ))}
    </div>
  );
}

/** Switches the levels between inches and the device's raw readings. */
function UnitToggle({ unit, onChange }: { unit: Unit; onChange: (unit: Unit) => void }) {
  return (
    <div className="unit-toggle" role="group" aria-label="Units">
      {(["inches", "raw"] as const).map((u) => (
        <button
          key={u}
          type="button"
          aria-pressed={unit === u}
          title={u === "raw" ? "The device's raw ADC readings (0-4095)" : "Inches, from the device's calibration"}
          onClick={() => onChange(u)}
        >
          {u === "raw" ? "ADC" : "Inches"}
        </button>
      ))}
    </div>
  );
}

function History({ id, unit }: { id: number; unit: Unit }) {
  const [range, setRange] = useState<Range>({ kind: "preset", seconds: 86_400 });
  // How much of the chart may lie past the present; known once the chart has been drawn.
  const [maxAhead, setMaxAhead] = useState(0);
  const live = range.kind !== "fixed";
  const age = useAge(id);
  const stale = age === undefined || age > STALE_SECONDS;
  const now = useNow();
  const view = viewOf(range, now, maxAhead);
  // The length of time up to the present, or the whole view if it ends before then.
  const history = Math.min(view.to, now) - view.from;
  // Allows a little for the arithmetic of working a view out and back.
  const preset = live ? PRESETS.find((p) => Math.abs(p.seconds - history) <= 1) : undefined;
  // The same `now` as the view on screen, not a fresh reading of the clock.
  const move = (next: View) => setRange(rangeFor(next, now, maxAhead));

  // Fetch once panning or zooming pauses.
  const settled = useSettled(range, 250);
  const { data, isError, isFetching, isPlaceholder, refresh } = useHistory(id, settled, maxAhead, unit);
  useNewReading(id, () => {
    if (settled.kind !== "fixed") refresh();
  });

  // What is on screen is incomplete: the range has moved and its data is still to come. A routine
  // refresh of a range already shown does not count.
  const loading = !isError && (!data || isPlaceholder || JSON.stringify(range) !== JSON.stringify(settled));
  const nothingInView = !data?.t.some((t) => t >= view.from && t <= view.to);

  return (
    <section className="history" aria-label="History">
      {isError && <p className="problem">Could not load the history.</p>}
      {/* The controls stay even without data, so that another span can still be chosen. */}
      <div className="card">
        {/* Holds the chart's place until the first data, so that the page does not jump. */}
        <div className={data ? "chart-area" : "chart-area waiting"}>
          {data && <LevelChart
              series={data}
              unit={unit}
              view={view}
              now={now}
              measured={maxAhead > 0}
              onMaxAhead={setMaxAhead}
              onViewChange={move}
            />}
          {loading && <div className="spinner" role="status" aria-label="Loading" />}
          {nothingInView && !(isError && !data) && (
            <div className="empty muted">{loading || isFetching ? "Loading…" : "No data in this span"}</div>
          )}
        </div>
        <div className="controls">
          <Presets
            selected={preset?.seconds ?? null}
            onSelect={(seconds) => setRange({ kind: "preset", seconds })}
          />
          <button
            type="button"
            className="to-live"
            disabled={live}
            title={!live ? undefined : stale ? "Following the present, but no new data is arriving" : "Following new data"}
            // Jumps to the present at the same zoom, as far along as the view can go.
            onClick={() => setRange({ kind: "live", seconds: view.to - view.from, ahead: maxAhead })}
          >
            {live ? (
              <>
                <span className={stale ? "dot stale-dot" : "dot"} aria-hidden="true" />
                Live
              </>
            ) : (
              <>
                Back to live
                <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
                  <path d="M1 1.5 8 6l-7 4.5zM9 1.5h2v9H9z" fill="currentColor" />
                </svg>
              </>
            )}
          </button>
          {data && (
            <div className="period muted">
              {formatDuration(history)} · averages of each {formatBucket(data.bucketSeconds)}
            </div>
          )}
        </div>
      </div>
      <p className="muted hint">Scroll or pinch to zoom. Drag or Shift + scroll to pan.</p>
    </section>
  );
}
