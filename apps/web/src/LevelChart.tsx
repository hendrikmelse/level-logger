import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import uPlot from "uplot";
import type { ChartSeries } from "@level-logger/shared";
import type { Unit } from "./api";
import { toPlotData, isolatedPoints, type PlotData } from "./gaps";
import { drawPeriods, tickLabel, tickSpace, TIME_INCREMENTS } from "./timeAxis";
import { MIN_RAW_Y_SPAN, pan, Y_INCREMENTS, yFloor, yLabels, yRange, zoomAt, type View } from "./view";

interface Props {
  series: ChartSeries;
  /** What the series holds: inches, or the device's raw readings. */
  unit: Unit;
  /** The span shown, so an empty stretch at either end still takes up its place on the axis. */
  view: View;
  /** The present, in epoch seconds, marked on the chart. */
  now: number;
  /** Whether `view` already allows for what `onMaxAhead` reported. */
  measured: boolean;
  /** Reports the most of the chart that may lie past the present, as a fraction of its width. */
  onMaxAhead: (maxAhead: number) => void;
  /** Called while the viewer pans or zooms. */
  onViewChange: (view: View) => void;
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function useDarkMode(): boolean {
  return useSyncExternalStore(
    (changed) => {
      darkQuery.addEventListener("change", changed);
      return () => darkQuery.removeEventListener("change", changed);
    },
    () => darkQuery.matches,
  );
}

/** Long enough to see which way the view went, short enough not to wait for. */
const GLIDE_MS = 120;

/**
 * The view can be moved until the present is this far in from its right edge: less on a narrow plot,
 * such as a phone's, where there is little width to spare.
 */
const leadPixels = (width: number) => (width < 450 ? 33 : 100);

/** That distance as a fraction of the span, for a plot `width` pixels wide. */
const maxAheadFor = (width: number) => leadPixels(width) / width;

/** Dragging this many pixels past that limit brings the edge glow to full strength. */
const GLOW_PIXELS = 100;

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

/** A phone on its side. The stylesheet uses the same test for its layout. */
const shortScreen = window.matchMedia("(orientation: landscape) and (max-height: 500px)");

// On a short screen the chart takes all the height there is, less the page and card around it.
const chartHeight = (width: number) =>
  shortScreen.matches ? Math.max(180, window.innerHeight - 20) : width < 500 ? 260 : 360;

const timeFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

interface Tip {
  left: number;
  flip: boolean;
  time: string;
  avg: number;
  min: number;
  max: number;
}

/** A dashed vertical line at the present, if it is on screen. */
function drawNow(u: uPlot, now: number, color: string) {
  const { ctx, bbox } = u;
  const ratio = uPlot.pxRatio;
  const right = bbox.left + bbox.width;
  const at = u.valToPos(now, "x", true);
  if (at < bbox.left || at > right + ratio) return;
  // Kept wholly inside the plot when the view ends right at the present.
  const x = Math.min(at, right - ratio / 2);
  ctx.save();
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.lineWidth = ratio;
  ctx.setLineDash([4 * ratio, 4 * ratio]);
  ctx.beginPath();
  ctx.moveTo(x, bbox.top);
  ctx.lineTo(x, bbox.top + bbox.height);
  ctx.stroke();
  ctx.font = `${11 * ratio}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.textAlign = "right";
  ctx.textBaseline = "bottom";
  ctx.fillText("now", x - 4 * ratio, bbox.top + bbox.height - 2 * ratio);
  ctx.restore();
}

/** The chart: average level as a line, with the min-to-max range shaded behind it. */
export function LevelChart({ series, unit, view, now, measured, onMaxAhead, onViewChange }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const [tip, setTip] = useState<Tip | null>(null);
  // Outlined only when tabbed to. The browser's own rule would also outline a clicked chart as soon
  // as a key is pressed, such as Shift for a sideways scroll.
  const [tabbedTo, setTabbedTo] = useState(false);
  const dark = useDarkMode();

  // The chart lives across renders; its callbacks read the latest props from here.
  const latest = useRef({ series, unit, view, now, onMaxAhead, onViewChange });
  latest.current = { series, unit, view, now, onMaxAhead, onViewChange };
  const wasMeasured = useRef(measured);
  // Lights the right edge briefly; set up with the chart.
  const bump = useRef(() => {});

  // What is on screen, which trails `view` while a move or zoom is animating.
  const shown = useRef(view);
  const target = useRef(view);
  // The present as drawn, and as headed for, kept in step with the view.
  const shownNow = useRef(now);
  const targetNow = useRef(now);
  const frame = useRef(0);
  // Set while dragging or pinching: the chart must stay under the pointer, so it is not animated.
  const direct = useRef(false);

  useEffect(() => {
    const el = host.current!;
    const text = cssVar("--muted");
    const grid = cssVar("--grid");
    const accent = cssVar("--accent");
    const axis = { stroke: text, grid: { stroke: grid, width: 1 }, ticks: { show: false } };
    // Seconds between the time axis ticks, which uPlot chooses as it draws.
    let tickIncrement = 3600;
    const chart = new uPlot(
      {
        width: el.clientWidth,
        height: chartHeight(el.clientWidth),
        scales: {
          x: { time: true, range: () => [shown.current.from, shown.current.to] },
          y: {
            // uPlot's own min and max include any sensor fault, so they are worked out here instead,
            // from the buckets that are not far below the rest.
            range: (u) => {
              const [, avg, lo, hi] = u.data as PlotData;
              // Raw readings are all real values, so every one is kept in the scale; only inches have faults to leave off.
              const raw = unit === "raw";
              const floor = raw ? -Infinity : yFloor(avg);
              let min = Infinity;
              let max = -Infinity;
              avg.forEach((a, i) => {
                const t = u.data[0][i]!;
                if (a == null || a < floor || t < shown.current.from || t > shown.current.to) return;
                min = Math.min(min, Math.max(lo[i] ?? a, floor));
                max = Math.max(max, hi[i] ?? a);
              });
              const minSpan = raw ? MIN_RAW_Y_SPAN : undefined;
              return min > max ? yRange(null, null, minSpan) : yRange(min, max, minSpan);
            },
          },
        },
        // Dragging pans (handled below), so uPlot's own drag selection is off.
        cursor: {
          y: false,
          drag: { x: false, y: false, setScale: false },
          // uPlot picks the nearest point however far off it is; past the end of the data or in a
          // gap there should be none.
          dataIdx: (u, seriesIdx, idx, xValue) => {
            const t = u.data[0][idx];
            if (seriesIdx === 0 || t === undefined) return idx;
            const bucket = latest.current.series.bucketSeconds;
            const reach = Math.max(bucket, 6 * ((u.scales.x!.max! - u.scales.x!.min!) / u.over.clientWidth));
            return Math.abs(t - xValue) <= reach ? idx : null;
          },
        },
        legend: { show: false },
        series: [
          {},
          {
            stroke: cssVar("--line"),
            width: 2,
            points: {
              // Only readings the line cannot reach.
              show: true,
              size: 5,
              fill: cssVar("--line"),
              filter: (u, seriesIdx) => isolatedPoints(u.data[seriesIdx]!),
            },
          },
          { stroke: "transparent", points: { show: false } },
          { stroke: "transparent", points: { show: false } },
        ],
        bands: [{ series: [3, 2], fill: cssVar("--band") }],
        axes: [
          {
            ...axis,
            size: 50,
            incrs: TIME_INCREMENTS,
            space: (_u, _axis, min, max, width) => tickSpace(max - min, width),
            values: (_u, ticks, _axis, _space, increment) => {
              tickIncrement = increment;
              return ticks.map((t) => tickLabel(t, increment));
            },
          },
          {
            ...axis,
            size: 40,
            // Left-aligned, `gap` in from the axis label, so that the numbers start at a fixed place
            // however wide they are. The stylesheet's --axis-inset lines other things up with it.
            align: 1,
            alignTo: 2,
            gap: 5,
            label: unit === "raw" ? "ADC" : "inches",
            labelSize: 20,
            labelFont: '12px system-ui, -apple-system, "Segoe UI", sans-serif',
            incrs: Y_INCREMENTS,
            values: (_u, ticks, _axis, _space, increment) => yLabels(ticks, increment),
          },
        ],
        hooks: {
          draw: [
            (u) => drawPeriods(u, tickIncrement, text),
            (u) => drawNow(u, shownNow.current, accent),
            // The plot's width is settled by the time it is drawn, here and after any resize.
            (u) => latest.current.onMaxAhead(maxAheadFor(u.over.clientWidth)),
          ],
          setCursor: [
            (u) => {
              const { left } = u.cursor;
              const idx = u.cursor.idxs?.[1];
              const t = idx == null ? undefined : u.data[0][idx];
              const avg = idx == null ? null : u.data[1]![idx];
              if (idx == null || t === undefined || avg == null || left === undefined || left < 0) return setTip(null);
              const x = u.over.offsetLeft + u.valToPos(t, "x");
              setTip({
                left: x,
                flip: x > u.width / 2,
                time: timeFormat.format(t * 1000),
                avg,
                min: u.data[2]![idx]!,
                max: u.data[3]![idx]!,
              });
            },
          ],
        },
      },
      toPlotData(latest.current.series),
      el,
    );
    plot.current = chart;

    const over = chart.over;
    // Shows on the right edge that there is nothing later to move to.
    const glow = over.appendChild(document.createElement("div"));
    glow.className = "edge-glow";
    // The stylesheet turns the strength into both how bright it is and how far it reaches.
    // While `held` by a drag it follows the pointer exactly; otherwise it eases to the new strength.
    const setGlow = (strength: number, held = false) => {
      glow.classList.toggle("held", held);
      glow.style.setProperty("--pull", String(Math.min(1, Math.max(0, strength))));
    };
    let glowTimer = 0;
    bump.current = () => {
      setGlow(1);
      clearTimeout(glowTimer);
      glowTimer = window.setTimeout(() => setGlow(0), 180);
    };
    const change = (next: View) => latest.current.onViewChange(next);
    /** How far, in seconds, a move of `seconds` would carry the view past its limit. */
    const overshoot = (from: View, seconds: number) =>
      from.to + seconds - (latest.current.now + (from.to - from.from) * maxAheadFor(over.clientWidth));
    // Measured on the view being headed for, so that quick successive zooms add up correctly.
    const timeAt = (clientX: number) => {
      const v = latest.current.view;
      const box = over.getBoundingClientRect();
      return v.from + ((clientX - box.left) / box.width) * (v.to - v.from);
    };
    // What a zoom keeps in place: the time under the pointer, or the present if the pointer is past it.
    const anchorAt = (clientX: number) => Math.min(timeAt(clientX), latest.current.now);
    const secondsPerPixel = (v: View) => (v.to - v.from) / over.clientWidth;

    // One pointer pans; two pinch. Each gesture is measured from where it started.
    const pointers = new Map<number, number>();
    let start: { view: View; centre: number; width: number; anchor: number } | null = null;
    const measure = () => {
      const xs = [...pointers.values()];
      const centre = xs.reduce((a, b) => a + b, 0) / xs.length;
      return { centre, width: xs.length > 1 ? Math.abs(xs[0]! - xs[1]!) : 0 };
    };
    const restart = () => {
      if (pointers.size === 0) {
        start = null;
        return;
      }
      const m = measure();
      start = { view: latest.current.view, ...m, anchor: anchorAt(m.centre) };
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      over.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, e.clientX);
      restart();
    };
    const move = (e: PointerEvent) => {
      if (!pointers.has(e.pointerId) || !start) return;
      pointers.set(e.pointerId, e.clientX);
      const m = measure();
      // Ignore the jitter of a click or tap, but nothing once the drag is under way.
      if (pointers.size === 1 && !over.classList.contains("dragging") && Math.abs(m.centre - start.centre) < 3) return;
      let next = start.view;
      const pinching = start.width > 10 && m.width > 10;
      if (pinching) next = zoomAt(next, start.anchor, start.width / m.width);
      let seconds = (start.centre - m.centre) * secondsPerPixel(next);
      // Only a plain drag: a pinch is zooming, not trying to move on.
      let pulled = pointers.size === 1 ? overshoot(next, seconds) / secondsPerPixel(next) : 0;
      // Travel beyond full stretch is forgotten, by bringing the start of the drag along, so that
      // turning back shrinks the glow at once and then pans.
      const excess = pulled - GLOW_PIXELS;
      if (excess > 0) {
        start.centre -= excess;
        seconds -= excess * secondsPerPixel(next);
        pulled = GLOW_PIXELS;
      }
      setGlow(pulled / GLOW_PIXELS, true);
      next = pan(next, seconds);
      over.classList.add("dragging");
      direct.current = true;
      change(next);
    };
    const up = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return;
      if (pointers.size === 0) {
        over.classList.remove("dragging");
        setGlow(0);
        // A frame later, so that the gesture's last movement is still drawn without animation.
        requestAnimationFrame(() => (direct.current = false));
      }
      restart();
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = latest.current.view;
      const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      const pixels = (sideways ? e.deltaX : e.deltaY) * unit;
      // Shift + scroll or a sideways scroll pans; the rest zooms. Some browsers
      // turn a shifted wheel into a sideways one themselves and some do not.
      if (e.shiftKey || sideways) {
        const seconds = pixels * secondsPerPixel(v);
        // A second's grace, for the clock having moved on since the view was worked out.
        if (seconds > 0 && overshoot(v, seconds) > 1) bump.current();
        change(pan(v, seconds));
        return;
      }
      // A trackpad pinch arrives as a wheel with Ctrl held, in far smaller steps than scrolling. At
      // this rate the chart stretches about as much as the fingers do. The limit is for a real wheel
      // turned with Ctrl, whose steps are large.
      const rate = e.ctrlKey ? 0.01 * Math.max(-25, Math.min(25, pixels)) : 0.002 * pixels;
      change(zoomAt(v, anchorAt(e.clientX), Math.exp(rate)));
    };
    const hideTip = () => {
      chart.setCursor({ left: -10, top: -10 });
      setTip(null);
    };
    // A mouse takes the tooltip with it when it leaves. A finger cannot hover, so after a tap the
    // tooltip stays until something else is touched.
    const leave = (e: PointerEvent) => {
      if (e.pointerType === "mouse") hideTip();
    };
    const elsewhere = (e: PointerEvent) => {
      if (!over.contains(e.target as Node)) hideTip();
    };
    over.addEventListener("pointerleave", leave);
    document.addEventListener("pointerdown", elsewhere);
    over.addEventListener("pointerdown", down);
    over.addEventListener("pointermove", move);
    over.addEventListener("pointerup", up);
    over.addEventListener("pointercancel", up);
    over.addEventListener("wheel", wheel, { passive: false });

    const fit = () => chart.setSize({ width: el.clientWidth, height: chartHeight(el.clientWidth) });
    const resize = new ResizeObserver(fit);
    resize.observe(el);
    // The height of a short screen can change alone, as a phone's browser bars come and go.
    window.addEventListener("resize", fit);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", fit);
      document.removeEventListener("pointerdown", elsewhere);
      clearTimeout(glowTimer);
      bump.current = () => {};
      chart.destroy();
      plot.current = null;
      setTip(null);
    };
    // Rebuilt when the theme or the unit changes: the colours are drawn into the canvas, and the scale
    // and axis label belong to the unit.
  }, [dark, unit]);

  useEffect(() => {
    plot.current?.setData(toPlotData(series));
  }, [series]);

  // Moves and zooms glide to the new view, as does each second's step of a live one, except while it is
  // being dragged or pinched. The line at the present glides with it.
  useEffect(() => {
    const next = { from: view.from, to: view.to };
    target.current = next;
    targetNow.current = now;
    const show = (v: View, at: number) => {
      shown.current = v;
      shownNow.current = at;
      plot.current?.setScale("x", { min: v.from, max: v.to });
    };
    cancelAnimationFrame(frame.current);
    // The first allowance for the room ahead is part of loading the page, so it is not animated.
    const loading = !wasMeasured.current;
    wasMeasured.current = measured;
    if (loading || direct.current || reducedMotion.matches) return show(next, now);

    const start = shown.current;
    const startNow = shownNow.current;
    const began = performance.now();
    const step = (time: number) => {
      const done = Math.min(1, Math.max(0, (time - began) / GLIDE_MS));
      const eased = 1 - (1 - done) ** 3;
      const between = (a: number, b: number) => a + (b - a) * eased;
      const end = target.current;
      show({ from: between(start.from, end.from), to: between(start.to, end.to) }, between(startNow, targetNow.current));
      if (done < 1) frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  }, [view.from, view.to, now]);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const keys = (e: KeyboardEvent) => {
    const span = view.to - view.from;
    const zoomBy = (factor: number) => zoomAt(view, view.from + span / 2, factor);
    const next =
      e.key === "ArrowLeft"
        ? pan(view, -span / 4)
        : e.key === "ArrowRight"
          ? pan(view, span / 4)
          : e.key === "+" || e.key === "="
            ? zoomBy(0.5)
            : e.key === "-"
              ? zoomBy(2)
              : null;
    if (!next) return;
    e.preventDefault();
    const maxAhead = maxAheadFor(plot.current!.over.clientWidth);
    if (e.key === "ArrowRight" && next.to > now + span * maxAhead + 1) bump.current();
    onViewChange(next);
  };

  // Raw readings are counts, so a bucket's average needs fewer decimals than inches do.
  const digits = unit === "raw" ? 1 : 2;

  return (
    <div className="chart">
      <div
        ref={host}
        className={tabbedTo ? "plot tabbed-to" : "plot"}
        // Asked at the moment of focus, when the browser knows whether a click or a key brought it.
        onFocus={(e) => setTabbedTo(e.target.matches(":focus-visible"))}
        onBlur={() => setTabbedTo(false)}
        tabIndex={0}
        role="img"
        aria-label="Water level over time. Arrow keys pan, plus and minus zoom."
        onKeyDown={keys}
      />
      {tip && (
        <div className={tip.flip ? "tip flip" : "tip"} style={{ left: tip.left }}>
          <div className="muted">{tip.time}</div>
          <strong>
            {tip.avg.toFixed(digits)} {unit === "raw" ? "ADC" : "in"}
          </strong>
          <div className="muted">
            {tip.min.toFixed(digits)} – {tip.max.toFixed(digits)}
          </div>
        </div>
      )}
    </div>
  );
}
