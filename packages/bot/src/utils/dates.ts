/**
 * @fileoverview Use the Indiana wall clock for schedules and Hack Night dates.
 *
 * Every bot instance must use the same `minuteId` in its Redis claim.
 * Host time zones can produce different keys and let two instances fire the same schedule.
 */
import { panic } from "better-result";

export const TIME_ZONE = "America/Indiana/Indianapolis";

const formatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

export interface CalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function wallClock(at: Date): WallClock {
  const formatted = new Map(formatter.formatToParts(at).map((part) => [part.type, part.value]));
  const read = (name: Intl.DateTimeFormatPartTypes): number => {
    const raw = formatted.get(name);
    if (raw === undefined) return panic(`Intl omitted ${name} for ${TIME_ZONE}`);
    return Number(raw);
  };
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    second: read("second"),
  };
}

/** How far this zone runs ahead of UTC at `at`, in milliseconds. */
function offsetMs(at: Date): number {
  const local = wallClock(at);
  const represented = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute,
    local.second,
  );
  // `formatToParts` resolves to the second, so compare against a whole second.
  return represented - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * Adapt Indiana time for Lightning Time, which reads the host's local Date getters.
 *
 * Use the return value only for display. Use the original instant for comparisons and storage.
 */
export function wallClockDate(at: Date): Date {
  const { year, month, day, hour, minute, second } = wallClock(at);
  // Milliseconds are zone-independent: no real zone offsets by a sub-second.
  return new Date(year, month - 1, day, hour, minute, second, at.getUTCMilliseconds());
}

/** The calendar date `at` falls on in this zone. */
export function calendarDate(at: Date): CalendarDate {
  const { year, month, day } = wallClock(at);
  return { year, month, day };
}

/** The instant of the midnight that ends the day `at` falls on in this zone. */
export function nextMidnight(at: Date): Date {
  const { year, month, day } = wallClock(at);
  const wall = Date.UTC(year, month - 1, day + 1);
  // The offset at the guessed instant can differ from the offset at the real
  // one across a DST boundary, so refine once. This zone never changes clocks
  // at midnight, so the second pass is always a fixed point.
  const guess = wall - offsetMs(new Date(wall));
  return new Date(wall - offsetMs(new Date(guess)));
}

/**
 * Find the Friday that starts the Hack Night week containing `at`.
 *
 * Saturday and Sunday belong to the preceding Friday.
 * Noon UTC keeps the same calendar date in Indiana throughout the year.
 */
export function fridayOfWeek(at: Date): Date {
  const { year, month, day } = calendarDate(at);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return new Date(Date.UTC(year, month - 1, day - ((weekday + 2) % 7), 12));
}

/** Stable per-minute identity in this zone, used to make a schedule fire idempotent. */
export function minuteId(at: Date): string {
  const { year, month, day, hour, minute } = wallClock(at);
  return [year, month, day, hour, minute].map((part) => String(part).padStart(2, "0")).join("");
}
