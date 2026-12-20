import { describe, expect, it } from "vitest";
import { isolatedPoints, toPlotData } from "./gaps";

describe("toPlotData", () => {
  it("leaves contiguous buckets alone", () => {
    const d = toPlotData({ bucketSeconds: 60, t: [0, 60, 120], avg: [1, 2, 3], min: [1, 2, 3], max: [1, 2, 3] });
    expect(d[0]).toEqual([0, 60, 120]);
    expect(d[1]).toEqual([1, 2, 3]);
  });

  it("breaks the line across a gap", () => {
    const d = toPlotData({ bucketSeconds: 60, t: [0, 60, 600], avg: [1, 2, 3], min: [1, 2, 3], max: [1, 2, 3] });
    expect(d[0]).toEqual([0, 60, 120, 600]);
    expect(d[1]).toEqual([1, 2, null, 3]);
  });

  it("joins readings a minute apart, and marks only those cut off on both sides", () => {
    const d = toPlotData({ bucketSeconds: 1, t: [0, 60, 121, 1000], avg: [1, 2, 3, 4], min: [1, 2, 3, 4], max: [1, 2, 3, 4] });
    expect(d[1]).toEqual([1, 2, 3, null, 4]);
    expect(isolatedPoints(d[1])).toEqual([4]);
  });

  it("does not treat a few missing seconds as an outage", () => {
    const d = toPlotData({ bucketSeconds: 1, t: [0, 5], avg: [1, 2], min: [1, 2], max: [1, 2] });
    expect(d[0]).toEqual([0, 5]);
  });
});
