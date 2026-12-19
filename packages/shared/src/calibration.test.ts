import { describe, expect, it } from "vitest";
import { adcFromInches, inchesFromAdc, isDecreasing, reciprocalCalibration, reciprocalConstants } from "./calibration.js";
import { samplesFromBody } from "./ingest.js";

describe("inchesFromAdc", () => {
  const cal = { adc1: 200, inches1: 4, adc2: 600, inches2: 20 };
  it("passes through both calibration points", () => {
    expect(inchesFromAdc(200, cal)).toBeCloseTo(4);
    expect(inchesFromAdc(600, cal)).toBeCloseTo(20);
  });
  it("interpolates and extrapolates", () => {
    expect(inchesFromAdc(400, cal)).toBeCloseTo(12);
    expect(inchesFromAdc(0, cal)).toBeCloseTo(-4);
  });
  it("detects a falling calibration", () => {
    expect(isDecreasing(cal)).toBe(false);
    expect(isDecreasing({ adc1: 0, inches1: 30, adc2: 1000, inches2: 0 })).toBe(true);
  });
});

describe("reciprocal calibration", () => {
  // The old Arduino: height = 20.916 - 7447.8 / (raw * 5 / 3.3) = 20.916 - 4915.548 / raw.
  const cal = reciprocalCalibration(20.916, -(7447.8 * 3.3) / 5);
  it("reproduces the old Arduino conversion", () => {
    for (const raw of [150, 300, 512, 1000]) {
      expect(inchesFromAdc(raw, cal)).toBeCloseTo(-7447.8 * (1 / ((raw * 5) / 3.3)) + 20.916, 9);
    }
  });
  it("keeps its constants and inverts exactly", () => {
    const { a, b } = reciprocalConstants(cal);
    expect(a).toBeCloseTo(20.916, 9);
    expect(b).toBeCloseTo(-4915.548, 6);
    expect(adcFromInches(inchesFromAdc(321, cal), cal)).toBeCloseTo(321, 6);
  });
  it("rises with raw, so it is not decreasing", () => {
    expect(isDecreasing(cal)).toBe(false);
    expect(isDecreasing(reciprocalCalibration(0, 100))).toBe(true);
  });
  it("inverts a linear calibration too", () => {
    expect(adcFromInches(12, { adc1: 200, inches1: 4, adc2: 600, inches2: 20 })).toBeCloseTo(400);
  });
});

describe("samplesFromBody", () => {
  it("places evenly spaced samples before the arrival time, newest last", () => {
    expect(samplesFromBody({ samples: [1, 2, 3], interval_ms: 500 })).toEqual([
      { adc: 1, agoMs: 1000 },
      { adc: 2, agoMs: 500 },
      { adc: 3, agoMs: 0 },
    ]);
  });
  it("keeps explicit ages and treats a single value as now", () => {
    expect(samplesFromBody({ readings: [{ adc: 9, ago_ms: 250 }] })).toEqual([{ adc: 9, agoMs: 250 }]);
    expect(samplesFromBody({ adc: 7 })).toEqual([{ adc: 7, agoMs: 0 }]);
  });
});
