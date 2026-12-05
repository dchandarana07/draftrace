/**
 * Instructor-facing words for course-scoped access (server/lib/courseAccess.ts):
 * LMS assignments belong to every instructor and TA of their course; TAs can
 * read but not change settings; standalone quizzes stay with their creator.
 */

export const EMPTY_LIST_NOTE =
  'No assignments yet. Create one with “New quiz” or “New coding assignment”, or open DraftTrace from an assignment in your course. ' +
  'Course assignments appear here for every instructor and TA of that course.'

export const READ_ONLY_NOTE =
  "You can view this course's submissions. Only the course's instructors can change this assignment's settings."

export function canvasSyncNote(r: { courses?: number; failed?: number; synced: number }): string {
  const reached = Math.max(0, (r.courses ?? 1) - (r.failed ?? 0))
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`
  const base = `Synced ${n(r.synced, 'assignment', 'assignments')} from ${n(reached, 'Canvas course', 'Canvas courses')}.`
  return r.failed ? `${base} ${n(r.failed, 'course', 'courses')} could not be reached; try again in a minute.` : base
}
