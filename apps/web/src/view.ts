// The arithmetic behind what the chart shows. All times are epoch seconds.

export interface View {
  from: number;
  to: number;
}

/**
 * "Preset" and "live" ranges follow the present; a fixed range stays put. A preset shows `seconds` of
 * history with as much room ahead of the present as is allowed. A live range is `seconds` long in all,
 * of which the fraction `ahead` lies past the present.
 */
export type Range =
  | { kind: "preset"; seconds: number }
  | { kind: "live"; seconds: number; ahead?: number }
  | ({ kind: "fixed" } & View);

export const MIN_SPAN = 60;
export const MAX_SPAN = 2 * 365 * 86_400;
/** The y axis never covers less than this, so sensor noise on a still pit does not fill the chart. */
export const MIN_Y_SPAN = 2;
/** Buckets across the visible span. */
const POINTS = 800;

/** `maxAhead` is the most of a view that may lie past the present, as a fraction of its length. */
export function viewOf(range: Range, now: number, maxAhead = 0): View {
  if (range.kind === "fixed") return { from: range.from, to: range.to };
  if (range.kind === "preset") {
    const from = now - range.seconds;
    return { from, to: from + range.seconds / (1 - maxAhead) };
  }
  const to = now + range.seconds * (range.ahead ?? 0);
  return { from: to - range.seconds, to };
}

/**
 * The range for a view the viewer moved to: one that reaches the present follows it again. It may run
 * past the present by at most `maxAhead` of its length. `now` must be the one the view being moved was
 * worked out with, or a zoom about the present would shift it.
 */
export function rangeFor(view: View, now: number, maxAhead: number): Range {
  const span = Math.min(MAX_SPAN, Math.max(MIN_SPAN, view.to - view.from));
  // A few seconds of slack: the view on screen can be that far behind the clock.
  if (view.to >= now - Math.max(6, span * 0.005)) {
    const ahead = Math.min(maxAhead, Math.max(0, (view.to - now) / span));
    // Not rounded: at short spans that would swallow a gentle zoom.
    return { kind: "live", seconds: span, ahead };
  }
  return { kind: "fixed", from: view.to - span, to: view.to };
}

/** Scales the span by `factor` (below 1 zooms in), keeping the time `anchor` where it is on screen. */
export function zoomAt(view: View, anchor: number, factor: number): View {
  const span = view.to - view.from;
  const next = Math.min(MAX_SPAN, Math.max(MIN_SPAN, span * factor));
  const from = anchor - ((anchor - view.from) / span) * next;
  return { from, to: from + next };
}

export function pan(view: View, seconds: number): View {
  return { from: view.from + seconds, to: view.to + seconds };
}

/**
 * What to request for a view: a span's width extra on each side (none in the future), so panning has
 * data to show at once, with the point count scaled to keep the same detail.
 */
export function fetchWindow(view: View, now: number): View & { maxPoints: number } {
  const span = view.to - view.from;
  const from = Math.floor(view.from - span);
  const to = Math.ceil(Math.min(now, view.to + span));
  const end = Math.max(to, from + 1);
  return { from, to: end, maxPoints: Math.min(5000, Math.max(10, Math.round((POINTS * (end - from)) / span))) };
}

export function yRange(dataMin: number | null, dataMax: number | null): [number, number] {
  if (dataMin == null || dataMax == null) return [0, MIN_Y_SPAN];
  const span = Math.max((dataMax - dataMin) * 1.15, MIN_Y_SPAN);
  let low = (dataMin + dataMax) / 2 - span / 2;
  // A level cannot sensibly sit below zero unless the readings themselves do.
  if (dataMin >= 0) low = Math.max(0, low);
  return [low, low + span];
}

/** A span's length in its two largest units: "45m", "7h 14m", "24h", "2d 5h", "30d". */
export function formatDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  // Under two days, hours read better than days ("24h", not "1d").
  if (minutes < 48 * 60) return join(Math.floor(minutes / 60), "h", minutes % 60, "m");
  const hours = Math.round(seconds / 3600);
  return join(Math.floor(hours / 24), "d", hours % 24, "h");
}

function join(big: number, bigUnit: string, small: number, smallUnit: string): string {
  return small === 0 ? `${big}${bigUnit}` : `${big}${bigUnit} ${small}${smallUnit}`;
}

/** The y axis steps in 1, 2 or 5 times a power of ten. */
export const Y_INCREMENTS = [0.001, 0.01, 0.1, 1, 10, 100, 1000, 10_000].flatMap((power) =>
  [1, 2, 5].map((step) => Number((step * power).toPrecision(1))),
);

/** Axis labels for ticks `increment` apart, all with the same number of decimals. */
export function yLabels(ticks: number[], increment: number): string[] {
  const decimals = Math.max(0, -Math.floor(Math.log10(increment) + 1e-9));
  return ticks.map((t) => t.toFixed(decimals));
}
