/**
 * Instructor wording for the late counts of a timed attempt (the submissions
 * list recomputes them per session in SQL, server/lib/eventCountSql.ts; the
 * ingest route's definitions are in server/lib/assignmentGate.ts lateCounts).
 *
 *  lateEvents          edits (attention events, i.e. the tab hidden or
 *                      visible and the window losing or regaining focus,
 *                      excluded) whose DEVICE time is more than 2 minutes
 *                      after the deadline.
 *  lateArrivals        recorded events of any kind that REACHED the server
 *                      more than 2 minutes after the deadline (server clock).
 *  lateStampedArrived  edits that did both: device time and arrival after
 *                      that cutoff (the ingest-side lateStamped). The only
 *                      count that can put the review chip up.
 *
 * What they can and cannot say:
 *  - lateStampedArrived > 0: possibly written after time was up; a clock
 *    running ahead combined with a late upload looks the same. Check the
 *    replay. Review.
 *  - otherwise, lateArrivals > 0: something arrived late, but no edit that
 *    arrived late carries a late device time. A laptop closed or offline at
 *    the bell, a student who only came back to the tab after time was up (the
 *    return is recorded, stamped late, and is not an edit), or a back-dated
 *    upload. Caution. Any late-stamped edits here arrived in time: a device
 *    clock running ahead, said so in the same chip.
 *  - otherwise, lateEvents > 0: every event reached the server before the
 *    cutoff, so none can have been made after it. The device clock runs
 *    ahead (events between the deadline and the cutoff are not ruled out).
 *    Neutral.
 * Until 2026-11-18 attention events counted in lateEvents and the tone came
 * from lateEvents with any late arrival, which put a "late-stamped" chip on a
 * student who reopened a laptop after the bell.
 */
export type LateChip = { label: string; title: string; tone: 'neutral' | 'caution' | 'review' }

export function lateChip(lateEvents: number, lateArrivals: number, lateStampedArrived: number): LateChip | null {
  if (lateEvents <= 0 && lateArrivals <= 0) return null
  const ev = (n: number) => `${n} recorded event${n === 1 ? '' : 's'}`
  const edit = (n: number) => `${n} edit${n === 1 ? '' : 's'}`
  const carry = (n: number) => `${edit(n)} ${n === 1 ? 'carries' : 'carry'}`
  const clockAhead = (n: number, everything: boolean) =>
    `${carry(n)} a device time more than 2 minutes after the deadline, but ${everything ? 'everything' : n === 1 ? 'it' : 'each'} reached the server before then, so the student's device clock was running ahead.`
  if (lateStampedArrived > 0) {
    return {
      label: `${lateStampedArrived} late-stamped`,
      tone: 'review',
      title: `${carry(lateStampedArrived)} a device time more than 2 minutes after the deadline and reached the server after it; ${ev(lateArrivals)} reached the server after it in all. Writing after time was up shows this way; so does a device clock running ahead together with a late upload. Leaving or returning to the tab is not counted as an edit. Kept in the record; check the replay before drawing conclusions.`,
    }
  }
  if (lateArrivals > 0) {
    return {
      label: `${lateArrivals} arrived late`,
      tone: 'caution',
      title: `${ev(lateArrivals)} reached the server more than 2 minutes after the deadline, and no edit among them carries a device time more than 2 minutes after it. A laptop that was closed or offline at the bell sends its work like this when it reconnects (accepted for 15 minutes after the deadline), and a student who only came back to the tab after time was up shows this way too (the return is recorded, but it is not an edit); a back-dated upload would look the same. Arrival time alone does not say when it was written.${
        lateEvents > 0 ? ' ' + clockAhead(lateEvents, false) : ''
      } Kept in the record.`,
    }
  }
  return {
    label: 'clock ahead',
    tone: 'neutral',
    title: `${clockAhead(lateEvents, true)} Nothing reached the server more than 2 minutes after the deadline, so nothing was written after then.`,
  }
}
