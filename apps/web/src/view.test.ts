import { describe, expect, it } from "vitest";
import { blocksFor, formatDuration, MIN_RAW_Y_SPAN, MIN_SPAN, MIN_Y_SPAN, pan, rangeFor, Y_INCREMENTS, yFloor, yLabels, viewOf, yRange, zoomAt } from "./view";

describe("zooming and panning", () => {
  it("keeps the anchor in place when zooming", () => {
    expect(zoomAt({ from: 0, to: 1000 }, 250, 0.5)).toEqual({ from: 125, to: 625 });
  });

  it("does not zoom in past the minimum span", () => {
    const v = zoomAt({ from: 0, to: 100 }, 50, 0.01);
    expect(v.to - v.from).toBe(MIN_SPAN);
  });

  it("shifts both ends when panning", () => {
    expect(pan({ from: 100, to: 200 }, -30)).toEqual({ from: 70, to: 170 });
  });

  it("follows the present once a view reaches it", () => {
    expect(rangeFor({ from: 9000, to: 9998 }, 10_000, 0.1)).toEqual({ kind: "live", seconds: 998, ahead: 0 });
    expect(rangeFor({ from: 1000, to: 2000 }, 10_000, 0.1)).toEqual({ kind: "fixed", from: 1000, to: 2000 });
  });

  it("gives a preset its length of history, with the room ahead added to it", () => {
    expect(viewOf({ kind: "preset", seconds: 900 }, 20_000, 0.1)).toEqual({ from: 19_100, to: 20_100 });
  });

  it("leaves the present where it is when zooming about it", () => {
    const before = viewOf({ kind: "live", seconds: 60, ahead: 0.1 }, 1000);
    const after = rangeFor(zoomAt(before, 1000, 1.01), 1000, 0.1);
    expect(after).toMatchObject({ kind: "live" });
    if (after.kind !== "live") return;
    expect(after.seconds).toBeCloseTo(60.6);
    expect(after.ahead).toBeCloseTo(0.1);
  });

  it("lets a live view run a limited way past the present", () => {
    expect(rangeFor({ from: 9050, to: 10_050 }, 10_000, 0.1)).toEqual({ kind: "live", seconds: 1000, ahead: 0.05 });
    expect(rangeFor({ from: 9500, to: 10_500 }, 10_000, 0.1)).toEqual({ kind: "live", seconds: 1000, ahead: 0.1 });
    expect(viewOf({ kind: "live", seconds: 1000, ahead: 0.1 }, 20_000)).toEqual({ from: 19_100, to: 20_100 });
  });
});

describe("blocksFor", () => {
  it("covers the view with a span on each side, in aligned blocks", () => {
    // A day wants buckets of at most 140 s, so 120 s, in blocks of 96,000 s.
    const blocks = blocksFor({ from: 1_000_000, to: 1_086_400 }, 10_000_000);
    expect(blocks.every((b) => b.bucketSeconds === 120 && b.from % 96_000 === 0 && b.to - b.from === 96_000)).toBe(true);
    expect(blocks[0]!.from).toBeLessThanOrEqual(913_600);
    expect(blocks.at(-1)!.to).toBeGreaterThan(1_172_800);
  });

  it("asks for the same blocks after a small pan, and for none wholly in the future", () => {
    const view = { from: 1_000_000, to: 1_086_400 };
    expect(blocksFor({ from: view.from + 600, to: view.to + 600 }, 10_000_000)).toEqual(blocksFor(view, 10_000_000));
    expect(blocksFor(view, view.to).every((b) => b.from <= view.to)).toBe(true);
  });
});

describe("yRange", () => {
  it("does not magnify a nearly flat level", () => {
    const [low, high] = yRange(38.4, 38.6);
    expect(high - low).toBeCloseTo(MIN_Y_SPAN);
    expect((low + high) / 2).toBeCloseTo(38.5);
  });

  it("takes a wider minimum span for raw readings", () => {
    const [low, high] = yRange(950, 951, MIN_RAW_Y_SPAN);
    expect(high - low).toBeCloseTo(MIN_RAW_Y_SPAN);
  });

  it("does not go below zero for non-negative data", () => {
    expect(yRange(0.1, 0.2)).toEqual([0, MIN_Y_SPAN]);
  });
});

describe("yFloor", () => {
  it("leaves sensor faults off the scale", () => {
    const normal = Array.from({ length: 200 }, (_, i) => 1 + (i % 10) / 2);
    const floor = yFloor([...normal, -13, -4000, -9800]);
    expect(floor).toBeLessThan(1);
    expect(floor).toBeGreaterThan(-5);
  });

  it("keeps a real dip in view", () => {
    expect(yFloor([-3, -2, 0, 1, 2, 3, 4, 5])).toBeLessThanOrEqual(-3);
  });

  it("copes with nothing to go on", () => {
    expect(yFloor([null, undefined])).toBe(-Infinity);
  });
});

describe("formatDuration", () => {
  it("uses the two largest units and drops a zero", () => {
    expect([45 * 60, 3600, 26_040, 86_400, 2 * 86_400 + 5 * 3600, 30 * 86_400].map(formatDuration)).toEqual([
      "45m",
      "1h",
      "7h 14m",
      "24h",
      "2d 5h",
      "30d",
    ]);
  });
});

describe("y axis labels", () => {
  it("steps in ones, twos and fives, never quarters", () => {
    expect(Y_INCREMENTS).toEqual(expect.arrayContaining([0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10]));
    expect(Y_INCREMENTS).not.toContain(0.25);
  });

  it("gives every label the decimals the increment needs", () => {
    expect(yLabels([37.8, 38, 38.2], 0.2)).toEqual(["37.8", "38.0", "38.2"]);
    expect(yLabels([38, 38.05], 0.05)).toEqual(["38.00", "38.05"]);
    expect(yLabels([0, 10], 10)).toEqual(["0", "10"]);
  });
});
