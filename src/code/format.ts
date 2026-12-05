/** Formatting for the coding record pages: plain, short, unambiguous. */

const nf = new Intl.NumberFormat('en-US')
export const num = (n: number) => nf.format(n)

/** "1 character", "312 characters". */
export const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`

export function duration(ms: number): string {
  if (ms < 1000) return 'under a second'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  const rm = m % 60
  if (h < 24) return rm ? `${h} h ${rm} min` : `${h} h`
  const d = Math.floor(h / 24)
  const rh = h % 24
  return rh ? `${d} d ${rh} h` : `${d} d`
}

// en-US, 12-hour ("Sat, Nov 21, 10:49 PM"), the year only when it is not the
// current one: the one form every page uses, now in src/lib/dateFormat.ts
// (moved there so the writing and quiz pages share it). Every coding page
// formats dates and times with these.
import { clock, day, when } from '../lib/dateFormat'
export { clock, day, when }
export const sameDay = (a: number, b: number) => day(a) === day(b)
/** The time alone when everything happened on one day, else day and time. */
export const stamp = (ms: number, multiDay: boolean) => (multiDay ? when(ms) : clock(ms))
