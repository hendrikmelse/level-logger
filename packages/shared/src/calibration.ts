/**
 * How raw readings become inches. Either way a calibration is stored as two raw readings and the
 * height (inches) at each; `kind` says what curve runs through them:
 * - `linear` (the default): a straight line.
 * - `reciprocal`: `inches = a + b / raw`, the shape of the old Arduino's voltage-divider conversion.
 *   The two points fix `a` and `b`; see `reciprocalCalibration` to build one from `a` and `b`.
 * Raw values are whatever the device's ADC reports (0-1023 on the old Arduino, 0-4095 on the ESP32-C3).
 */
export type CalibrationKind = "linear" | "reciprocal";

export interface Calibration {
  kind?: CalibrationKind;
  adc1: number;
  inches1: number;
  adc2: number;
  inches2: number;
}

/** Used until a real calibration is entered: the full 10-bit range mapped to 0-40 inches. */
export const PLACEHOLDER_CALIBRATION: Calibration = { adc1: 0, inches1: 0, adc2: 1023, inches2: 40 };

/** Raw values the reciprocal constants are sampled at; any two positive, different values work. */
const RECIPROCAL_SAMPLE_ADCS = [100, 1000] as const;

/** A reciprocal calibration (`inches = a + b / raw`), stored as the two points it passes through. */
export function reciprocalCalibration(a: number, b: number): Calibration {
  const [adc1, adc2] = RECIPROCAL_SAMPLE_ADCS;
  return { kind: "reciprocal", adc1, inches1: a + b / adc1, adc2, inches2: a + b / adc2 };
}

/** The `a` and `b` of `inches = a + b / raw` through a reciprocal calibration's two points. */
export function reciprocalConstants(cal: Calibration): { a: number; b: number } {
  const b = (cal.inches1 - cal.inches2) / (1 / cal.adc1 - 1 / cal.adc2);
  return { a: cal.inches1 - b / cal.adc1, b };
}

/** The raw reading (not rounded) that a calibration turns into `inches`; the inverse of `inchesFromAdc`. */
export function adcFromInches(inches: number, cal: Calibration): number {
  if (cal.kind === "reciprocal") {
    const { a, b } = reciprocalConstants(cal);
    return b / (inches - a);
  }
  const slope = (cal.inches2 - cal.inches1) / (cal.adc2 - cal.adc1);
  return cal.adc1 + (inches - cal.inches1) / slope;
}

export function inchesFromAdc(adc: number, cal: Calibration): number {
  if (cal.kind === "reciprocal") {
    const { a, b } = reciprocalConstants(cal);
    return a + b / adc;
  }
  const slope = (cal.inches2 - cal.inches1) / (cal.adc2 - cal.adc1);
  return cal.inches1 + (adc - cal.adc1) * slope;
}

/** True when a larger raw value means a lower water level (the min and max swap on conversion). */
export function isDecreasing(cal: Calibration): boolean {
  // Linear: the slope's sign. Reciprocal: inches fall with raw when b is positive (for positive raw values).
  if (cal.kind === "reciprocal") return reciprocalConstants(cal).b > 0;
  return (cal.inches2 - cal.inches1) / (cal.adc2 - cal.adc1) < 0;
}
