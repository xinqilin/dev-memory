import { expect, test } from "bun:test";
import { dayStart, localDay, localTime } from "../src/core/day";

// Built from local time, so these hold in any time zone the tests run in.
test("a day is the one on the user's own calendar, not UTC's", () => {
  expect(localDay(new Date(2026, 9, 1, 1, 30).toISOString())).toBe("2026-10-01");
  expect(localDay(new Date(2026, 8, 30, 23, 30).toISOString())).toBe("2026-09-30");
  expect(localTime(new Date(2026, 8, 30, 23, 5).toISOString())).toBe("23:05");
  expect(new Date(dayStart("2026-09-30", 1)).getTime()).toBe(new Date(2026, 9, 1).getTime());
});

test("what is already a day, or not a time, is left alone; a day typed wrong is refused", () => {
  expect(localDay("2026-10-01")).toBe("2026-10-01");
  expect(localDay("unknown")).toBe("unknown");
  expect(localDay(null)).toBeNull();
  expect(() => dayStart("10/1")).toThrow("2026-10-01");
});
