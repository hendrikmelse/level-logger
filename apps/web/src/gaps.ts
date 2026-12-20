import type { ChartSeries } from "@level-logger/shared";

export type PlotData = [number[], (number | null)[], (number | null)[], (number | null)[]];

/** The shortest silence drawn as a break in the line. */
const MIN_GAP_SECONDS = 150;

/** The points with a break on both sides, which no line passes through and so need a dot. */
export function isolatedPoints(values: ArrayLike<number | null | undefined>): number[] {
  return Array.from(values).flatMap((v, i) => (v != null && values[i - 1] == null && values[i + 1] == null ? [i] : []));
}

/** Joins neighbouring blocks of history, given oldest first and all with the same bucket width. */
export function joinSeries(blocks: ChartSeries[]): ChartSeries {
  return {
    bucketSeconds: blocks[0]?.bucketSeconds ?? 1,
    t: blocks.flatMap((b) => b.t),
    avg: blocks.flatMap((b) => b.avg),
    min: blocks.flatMap((b) => b.min),
    max: blocks.flatMap((b) => b.max),
  };
}

/**
 * Arranges a series for uPlot ([time, avg, min, max]) and breaks the line wherever data is missing,
 * by inserting an empty point after the last bucket before a gap. Without that the chart would
 * draw a straight line across an outage.
 */
export function toPlotData(s: ChartSeries): PlotData {
  const out: PlotData = [[], [], [], []];
  const push = (t: number, avg: number | null, min: number | null, max: number | null) => {
    out[0].push(t);
    out[1].push(avg);
    out[2].push(min);
    out[3].push(max);
  };
  // The old logger wrote only on a change or about once a minute, so a minute or two between readings
  // is its normal spacing, not an outage.
  const gap = Math.max(s.bucketSeconds * 2.5, MIN_GAP_SECONDS);
  s.t.forEach((t, i) => {
    const prev = s.t[i - 1];
    if (prev !== undefined && t - prev > gap) push(prev + s.bucketSeconds, null, null, null);
    push(t, s.avg[i]!, s.min[i]!, s.max[i]!);
  });
  return out;
}
