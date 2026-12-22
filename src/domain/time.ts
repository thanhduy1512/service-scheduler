import { DomainError } from "./errors.js";

export interface Slot {
  start: Date;
  end: Date;
}

export interface OpeningHours {
  timezone: string; // IANA name
  opensAt: string; // "HH:MM" or "HH:MM:SS", local time
  closesAt: string;
}

/** ISO 8601 with an explicit offset. Local times without one are ambiguous and rejected. */
const INSTANT = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export function parseInstant(value: string): Date {
  const match = INSTANT.exec(value);
  const date = new Date(value);
  if (!match || !isCalendarDate(match[1]!) || Number.isNaN(date.getTime())) {
    throw new DomainError("INVALID_REQUEST", "startTime must be ISO 8601 with an offset, e.g. 2027-01-11T09:00:00+01:00");
  }
  return date;
}

/** Rejects dates such as 2027-02-30, which JavaScript would silently roll over. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

export function slotFrom(start: Date, durationMinutes: number): Slot {
  return { start, end: new Date(start.getTime() + durationMinutes * 60_000) };
}

function localParts(instant: Date, timezone: string): { date: string; seconds: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value;
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    seconds: Number(get("hour")) * 3600 + Number(get("minute")) * 60 + Number(get("second")),
  };
}

function secondsOfDay(time: string): number {
  const [h = 0, m = 0, s = 0] = time.split(":").map(Number);
  return h * 3600 + m * 60 + s;
}

/** The whole slot must fall inside one local day's opening hours. */
export function isWithinOpeningHours(slot: Slot, hours: OpeningHours): boolean {
  const start = localParts(slot.start, hours.timezone);
  const end = localParts(slot.end, hours.timezone);
  return (
    start.date === end.date &&
    start.seconds >= secondsOfDay(hours.opensAt) &&
    end.seconds <= secondsOfDay(hours.closesAt)
  );
}

/**
 * Every start on the given local date whose slot fits the opening hours.
 * Scans real instants, so DST days need no special case.
 */
export function startTimesOn(date: string, hours: OpeningHours, durationMinutes: number, stepMinutes = 30): Slot[] {
  const midnightUtc = Date.parse(`${date}T00:00:00Z`);
  const slots: Slot[] = [];
  // UTC offsets range from -12h to +14h, so this window covers the local day everywhere.
  for (let t = midnightUtc - 14 * 3_600_000; t < midnightUtc + 36 * 3_600_000; t += stepMinutes * 60_000) {
    const slot = slotFrom(new Date(t), durationMinutes);
    if (localParts(slot.start, hours.timezone).date === date && isWithinOpeningHours(slot, hours)) slots.push(slot);
  }
  return slots;
}
