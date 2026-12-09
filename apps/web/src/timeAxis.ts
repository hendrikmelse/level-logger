// The time axis: short tick labels, and under them a labelled line spanning each day (or year).
// Times are epoch seconds and everything is in the viewer's time zone.
import uPlot from "uplot";

const DAY = 86_400;

const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

/** The gaps allowed between ticks: uPlot's own, plus two minutes. Months and years are nominal. */
export const TIME_INCREMENTS = [
  ...[1, 5, 10, 15, 30],
  ...[1, 2, 5, 10, 15, 30].map((n) => n * 60),
  ...[1, 2, 3, 4, 6, 8, 12].map((n) => n * 3600),
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15].map((n) => n * DAY),
  ...[1, 2, 3, 4, 6].map((n) => n * MONTH),
  ...[1, 2, 5, 10].map((n) => n * YEAR),
];

export type Unit = "day" | "year";

/** What the ticks leave unsaid, for ticks `increment` seconds apart. */
export function groupUnit(increment: number): Unit | null {
  if (increment < DAY) return "day";
  return increment < 365 * DAY ? "year" : null;
}

export function tickLabel(time: number, increment: number): string {
  const at = new Date(time * 1000);
  if (increment >= 365 * DAY) return String(at.getFullYear());
  if (increment >= 28 * DAY) return at.toLocaleDateString(undefined, { month: "short" });
  if (increment >= DAY) return `${at.getMonth() + 1}/${at.getDate()}`;
  const two = (n: number) => String(n).padStart(2, "0");
  const minutes = increment < 3600 ? `:${two(at.getMinutes())}` : "";
  const seconds = increment < 60 ? `:${two(at.getSeconds())}` : "";
  return `${at.getHours() % 12 || 12}${minutes}${seconds}${at.getHours() < 12 ? "am" : "pm"}`;
}

/**
 * The least pixels between ticks, for a span of `seconds` drawn `width` pixels wide. Labels grow
 * longer as the ticks get closer in time ("4pm", "4:15pm", "4:15:30pm") and need more room.
 */
export function tickSpace(seconds: number, width: number): number {
  const closest = (seconds * 50) / width;
  if (closest < 60) return 76;
  return closest < 3600 ? 64 : 50;
}

export interface Period {
  /** The part of the day or year that is within the view. */
  start: number;
  end: number;
  /** A moment inside it, for naming it. */
  date: Date;
  /** Whether its real beginning and end are in view, rather than cut off by an edge. */
  begins: boolean;
  ends: boolean;
}

export function periods(from: number, to: number, unit: Unit): Period[] {
  const first = new Date(from * 1000);
  const year = first.getFullYear();
  // Built from calendar fields, so that days made longer or shorter by daylight saving come out right.
  const boundary = (n: number) =>
    (unit === "day" ? new Date(year, first.getMonth(), first.getDate() + n) : new Date(year + n, 0, 1)).getTime() / 1000;
  const out: Period[] = [];
  for (let n = 0; boundary(n) < to; n++) {
    const start = Math.max(from, boundary(n));
    const end = Math.min(to, boundary(n + 1));
    out.push({ start, end, date: new Date(boundary(n) * 1000), begins: boundary(n) >= from, ends: boundary(n + 1) <= to });
  }
  return out;
}

/** The names to try, longest first. */
function names(date: Date, unit: Unit): string[] {
  if (unit === "year") return [String(date.getFullYear())];
  const year = date.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  return [
    date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year }),
    date.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
  ];
}

/** The length of a line's fade, towards a name and off a cut-off end. */
const FADE = 16;
/** What is left of the line behind the name, relative to the rest of the line. */
const BEHIND = 0.25;

/** Draws the labelled lines below the tick labels of a chart whose ticks are `increment` apart.
 * `color` must be a six-digit hex colour. */
export function drawPeriods(u: uPlot, increment: number, color: string) {
  const unit = groupUnit(increment);
  const { min, max } = u.scales.x!;
  if (!unit || min == null || max == null) return;
  const px = uPlot.pxRatio;
  const y = Math.round(u.bbox.top + u.bbox.height + 36 * px);
  const { ctx } = u;
  ctx.save();
  ctx.font = `${12 * px}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineWidth = px;
  const stroke = (x0: number, y0: number, x1: number, y1: number) => {
    ctx.globalAlpha = 0.4;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
    ctx.globalAlpha = 1;
  };
  for (const period of periods(min, max, unit)) {
    // An end that is really there is inset, to leave a break before the next section, and marked
    // with a tick. One cut off by the edge of the chart runs to the edge and fades out instead.
    const x0 = u.valToPos(period.start, "x", true) + (period.begins ? 4 * px : 0);
    const x1 = u.valToPos(period.end, "x", true) - (period.ends ? 4 * px : 0);
    if (x1 <= x0) continue;
    if (period.begins) stroke(x0, y - 4 * px, x0, y + 4 * px);
    if (period.ends) stroke(x1, y - 4 * px, x1, y + 4 * px);

    const name = names(period.date, unit).find((n) => ctx.measureText(n).width <= x1 - x0);
    const middle = (x0 + x1) / 2;
    const half = name ? ctx.measureText(name).width / 2 + px : 0;
    const fade = FADE * px;
    const clamp = (v: number) => Math.min(1, Math.max(0, v));
    // How strong the line is at x: faded off cut-off ends, and down to a trace behind the name.
    const strength = (x: number) =>
      (period.begins ? 1 : clamp((x - x0) / fade)) *
      (period.ends ? 1 : clamp((x1 - x) / fade)) *
      (name ? BEHIND + (1 - BEHIND) * clamp((Math.abs(x - middle) - half) / fade) : 1);

    // A gradient with a stop wherever the strength changes direction.
    const gradient = ctx.createLinearGradient(x0, 0, x1, 0);
    const turns = [x0, x0 + fade, middle - half - fade, middle - half, middle + half, middle + half + fade, x1 - fade, x1];
    for (const x of turns) {
      if (x < x0 || x > x1) continue;
      const alpha = Math.round(strength(x) * 255).toString(16).padStart(2, "0");
      gradient.addColorStop(clamp((x - x0) / (x1 - x0)), `${color}${alpha}`);
    }
    ctx.strokeStyle = gradient;
    stroke(x0, y, x1, y);
    ctx.strokeStyle = color;
    if (name) ctx.fillText(name, middle, y);
  }
  ctx.restore();
}
