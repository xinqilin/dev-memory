// Days as the user lives them. Everything is stamped in UTC, and in Taipei a morning before 08:00 is
// still yesterday there, so a day is always worked out here and never cut out of a timestamp.

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The UTC instant a local calendar day starts at. */
export function dayStart(day: string, plusDays = 0): string {
  if (!DAY.test(day)) throw new Error(`a date looks like 2026-10-01, not "${day}"`);
  const [year, month, date] = day.split("-").map(Number);
  if (new Date(year, month - 1, date).getMonth() !== month - 1) throw new Error(`there is no ${day}`); // it would count on into another month
  return new Date(year, month - 1, date + plusDays).toISOString();
}

/** YYYY-MM-DD. A value that is already a day, or not a time at all, comes back as it is. */
export function localDay(ts: string): string;
export function localDay(ts: string | null): string | null;
export function localDay(ts: string | null): string | null {
  if (!ts || DAY.test(ts)) return ts;
  const at = new Date(ts);
  if (Number.isNaN(at.getTime())) return ts;
  return [at.getFullYear(), String(at.getMonth() + 1).padStart(2, "0"), String(at.getDate()).padStart(2, "0")].join("-");
}

/** HH:MM */
export function localTime(ts: string): string {
  const at = new Date(ts);
  return Number.isNaN(at.getTime()) ? ts : `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}
