// Reading the log files the old Arduino logger wrote to its SD card, and turning them back into the
// raw ADC values it measured. See `firmware/old/Level_Sensor.ino` for where the numbers come from.
import { adcFromInches, inchesFromAdc, reciprocalCalibration } from "@level-logger/shared";

/** The old sketch's conversion: `-7447.8 * (1 / (raw * 5 / 3.3)) + 20.916` on a 10-bit ADC. */
export const OLD_CALIBRATION = reciprocalCalibration(20.916, -(7447.8 * 3.3) / 5);

/** The old ADC was 10-bit, so a raw reading is a whole number from 0 to 1023. */
export const OLD_MAX_ADC = 1023;

/** The log prints two decimals, so a real height is at most 0.005 in from its raw value's conversion. */
const MAX_LOG_ERROR_INCHES = 0.006;

/**
 * The lowest raw value that gives a height at all (raw 0 would divide by zero). Readings near it are the
 * sensor losing contact, not water: the curve runs off to thousands of inches below zero. They are kept
 * (81 of the 13.7 million real readings) and the chart leaves them off its scale.
 */
export const OLD_MIN_ADC = 1;

/** The RTC kept fixed local standard time (Seattle, PST), with no daylight saving. */
export const OLD_UTC_OFFSET_HOURS = -8;

/** The files were named `MM-DD-YY.TXT` (the sketch's `FormatDate`). Returns null for any other name. */
export function parseOldFileName(name: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{2})-(\d{2})-(\d{2})\.txt$/i.exec(name);
  if (!m) return null;
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year: 2000 + Number(m[3]), month, day };
}

/** A line is `HH:MM:SS <inches>`, with the height printed to two decimals. Returns null if it is not. */
export function parseOldLine(line: string): { h: number; m: number; s: number; inches: number } | null {
  const m = /^(\d{2}):(\d{2}):(\d{2}) (-?\d+(?:\.\d+)?)\s*$/.exec(line);
  if (!m) return null;
  const [h, min, s] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (h > 23 || min > 59 || s > 59) return null;
  return { h, m: min, s, inches: Number(m[4]) };
}

/** The moment a log line was written, as a real instant. */
export function oldTimestamp(
  date: { year: number; month: number; day: number },
  time: { h: number; m: number; s: number },
  utcOffsetHours = OLD_UTC_OFFSET_HOURS,
): Date {
  const local = Date.UTC(date.year, date.month - 1, date.day, time.h, time.m, time.s);
  return new Date(local - utcOffsetHours * 3_600_000);
}

/**
 * The raw reading behind a logged height. The log rounds heights to two decimals, so this is the whole
 * number whose conversion lands closest; `error` is how far (inches) that conversion is from the logged
 * value. Null if no valid raw reading (1 to 1023) could have produced it.
 */
export function rawFromOldInches(inches: number): { adc: number; error: number } | null {
  const exact = adcFromInches(inches, OLD_CALIBRATION);
  if (!Number.isFinite(exact)) return null;
  const adc = Math.round(exact);
  if (adc < OLD_MIN_ADC || adc > OLD_MAX_ADC) return null;
  const error = Math.abs(inchesFromAdc(adc, OLD_CALIBRATION) - inches);
  // A height the sensor made is within the log's rounding (0.005) of some whole raw value.
  if (error > MAX_LOG_ERROR_INCHES) return null;
  return { adc, error };
}
