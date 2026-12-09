import { describe, expect, it, vi } from "vitest";
import { groupUnit, periods, tickLabel, tickSpace, TIME_INCREMENTS } from "./timeAxis";

// uPlot touches the DOM as soon as it is imported, and none of it is needed here.
vi.mock("uplot", () => ({ default: {} }));

const at = (...parts: [number, number, number, number?]) =>
  new Date(parts[0], parts[1], parts[2], parts[3] ?? 0).getTime() / 1000;

describe("periods", () => {
  it("cuts a view at midnight", () => {
    const found = periods(at(2026, 11, 7, 12), at(2026, 11, 8, 12), "day");
    expect(found.map((p) => [p.start, p.end])).toEqual([
      [at(2026, 11, 7, 12), at(2026, 11, 8)],
      [at(2026, 11, 8), at(2026, 11, 8, 12)],
    ]);
  });

  it("says which ends are really in view", () => {
    const found = periods(at(2026, 11, 7, 12), at(2026, 11, 8, 12), "day");
    expect(found.map((p) => [p.begins, p.ends])).toEqual([
      [false, true],
      [true, false],
    ]);
  });

  it("cuts a view at new year", () => {
    const found = periods(at(2026, 11, 1), at(2027, 1, 1), "year");
    expect(found.map((p) => p.date.getFullYear())).toEqual([2026, 2027]);
  });
});

describe("TIME_INCREMENTS", () => {
  it("has two minutes between one and five, and only ever grows", () => {
    expect(TIME_INCREMENTS.slice(TIME_INCREMENTS.indexOf(60), TIME_INCREMENTS.indexOf(60) + 3)).toEqual([60, 120, 300]);
    expect(TIME_INCREMENTS).toEqual([...TIME_INCREMENTS].sort((a, b) => a - b));
  });
});

describe("tickSpace", () => {
  it("leaves more room for longer labels", () => {
    expect(tickSpace(120, 800)).toBe(76);
    expect(tickSpace(6 * 3600, 800)).toBe(64);
    expect(tickSpace(7 * 86_400, 800)).toBe(50);
  });
});

describe("tick labels", () => {
  it("leaves the date to the line below", () => {
    expect(tickLabel(at(2026, 11, 7), 3600)).toBe("12am");
    expect(tickLabel(at(2026, 11, 7, 16), 1800)).toBe("4:00pm");
    expect(groupUnit(3600)).toBe("day");
    expect(groupUnit(2 * 86_400)).toBe("year");
    expect(groupUnit(365 * 86_400)).toBeNull();
  });
});
