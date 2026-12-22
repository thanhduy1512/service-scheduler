import { describe, expect, it } from "vitest";
import { isWithinOpeningHours, parseInstant, slotFrom, startTimesOn } from "../../src/domain/time.js";

const berlin = { timezone: "Europe/Berlin", opensAt: "08:00:00", closesAt: "18:00:00" };
const slot = (start: string, minutes = 60) => slotFrom(parseInstant(start), minutes);

describe("parseInstant", () => {
  it.each(["2027-01-11T09:00:00Z", "2027-01-11T10:00+01:00"])("accepts %s", (value) => {
    expect(parseInstant(value).toISOString()).toBe("2027-01-11T09:00:00.000Z");
  });

  it.each(["2027-01-11T09:00:00", "2027-01-11", "2027-02-30T09:00:00Z", "tomorrow"])("rejects %s", (value) => {
    expect(() => parseInstant(value)).toThrow(/ISO 8601/);
  });
});

describe("isWithinOpeningHours", () => {
  it.each([
    ["starts at opening", "2027-01-11T08:00:00+01:00", true],
    ["ends at closing", "2027-01-11T17:00:00+01:00", true],
    ["starts before opening", "2027-01-11T07:59:00+01:00", false],
    ["ends after closing", "2027-01-11T17:01:00+01:00", false],
    ["is judged in dealership time, not UTC", "2027-01-11T07:00:00Z", true],
    ["follows summer time", "2027-07-12T06:00:00Z", true],
  ])("%s", (_name, start, expected) => {
    expect(isWithinOpeningHours(slot(start), berlin)).toBe(expected);
  });

  it("rejects a slot that runs into the next day", () => {
    expect(isWithinOpeningHours(slot("2027-01-11T09:00:00+01:00", 1440), berlin)).toBe(false);
  });
});

describe("startTimesOn", () => {
  const starts = (date: string) => startTimesOn(date, berlin, 60).map((s) => s.start.toISOString());

  it("lists every half hour that still fits before closing", () => {
    const list = starts("2027-01-11");
    expect(list).toHaveLength(19);
    expect(list[0]).toBe("2027-01-11T07:00:00.000Z");
    expect(list.at(-1)).toBe("2027-01-11T16:00:00.000Z");
  });

  it("keeps local hours across the spring DST change", () => {
    expect(starts("2027-03-28")[0]).toBe("2027-03-28T06:00:00.000Z");
    expect(starts("2027-03-27")[0]).toBe("2027-03-27T07:00:00.000Z");
  });
});
