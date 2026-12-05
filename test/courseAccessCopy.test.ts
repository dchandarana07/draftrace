import { describe, expect, it } from 'vitest'
import { EMPTY_LIST_NOTE, READ_ONLY_NOTE, canvasSyncNote } from '../src/lib/courseAccessCopy'

describe('course access wording', () => {
  it('reports what a sync actually reached', () => {
    expect(canvasSyncNote({ courses: 1, failed: 0, synced: 1 })).toBe('Synced 1 assignment from 1 Canvas course.')
    expect(canvasSyncNote({ courses: 3, failed: 0, synced: 7 })).toBe('Synced 7 assignments from 3 Canvas courses.')
    expect(canvasSyncNote({ courses: 3, failed: 1, synced: 4 })).toBe(
      'Synced 4 assignments from 2 Canvas courses. 1 course could not be reached; try again in a minute.',
    )
    // An older server without per-course counts.
    expect(canvasSyncNote({ synced: 2 })).toBe('Synced 2 assignments from 1 Canvas course.')
  })

  it('no longer promises that a student launch makes an assignment appear for its instructor alone', () => {
    expect(EMPTY_LIST_NOTE).toContain('every instructor and TA')
    expect(EMPTY_LIST_NOTE).not.toMatch(/when a student/)
    expect(READ_ONLY_NOTE).toMatch(/only the course's instructors/i)
  })
})
