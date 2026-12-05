/**
 * Dates and times as every page shows them: "Sat, Nov 21, 10:49 PM" (weekday,
 * month, day, 12-hour time without seconds), with the year only when it is
 * not the current one ("Fri, Nov 21, 2025, 10:49 PM"). en-US, as the coding
 * pages first wrote it (the courses served are at a US university), in the
 * viewer's own time zone. Shared by the writing, quiz and coding pages
 * (src/code/format.ts takes when/clock/day from here). No imports, so any
 * bundle can use it.
 *
 * Seconds appear only where a page is about the order of events at
 * second precision (the replay and the event timeline): clockSeconds.
 * Downloaded files keep their own machine-readable timestamps.
 */

type When = number | string | Date

const make = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', o)
const dayTime = make({ weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const dayTimeYear = make({ weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
const dayOnly = make({ weekday: 'short', month: 'short', day: 'numeric' })
const dayOnlyYear = make({ weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
const timeOnly = make({ hour: 'numeric', minute: '2-digit' })
const timeSeconds = make({ hour: 'numeric', minute: '2-digit', second: '2-digit' })

const otherYear = (d: Date, now: number) => d.getFullYear() !== new Date(now).getFullYear()

/** "Sat, Nov 21, 10:49 PM"; "Fri, Nov 21, 2025, 10:49 PM" in another year. */
export function when(at: When, now: number = Date.now()): string {
  const d = new Date(at)
  return (otherYear(d, now) ? dayTimeYear : dayTime).format(d)
}

/** "Sat, Nov 21"; with the year when it is not the current one. */
export function day(at: When, now: number = Date.now()): string {
  const d = new Date(at)
  return (otherYear(d, now) ? dayOnlyYear : dayOnly).format(d)
}

/** "10:49 PM" */
export function clock(at: When): string {
  return timeOnly.format(new Date(at))
}

/** "10:49:05 PM": only where the order of events at second precision is the
 *  point (replay position, event timeline). */
export function clockSeconds(at: When): string {
  return timeSeconds.format(new Date(at))
}
