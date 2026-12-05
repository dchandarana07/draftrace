/**
 * An instructor who signs in with an admin-issued code (handle instr_*) can
 * never launch from an LMS, so they never get a course membership. Before
 * course-scoped access, the old Canvas sync could link their own "New quiz"
 * (title adoption) or rows they synced to a Canvas course. They must keep
 * their own rows: losing them would lock them out of their students' work
 * for good. Nobody else gains anything from this rule: an LTI identity's
 * handle is lti_*, and launch-made rows are never created by a code identity.
 */
import { describe, expect, it } from 'vitest'
import { canAccessAssignment, isCodeSignInInstructor, type AccessAssignment } from '../server/lib/courseAccess'

const codeInstructor = { id: 'ci', handle: 'instr_AbC123', role: 'instructor' }
const ltiInstructor = { id: 'li', handle: 'lti_abc_1234567', role: 'instructor' }
const adopted: AccessAssignment = { createdBy: 'ci', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null, ltiResourceLinkId: null }

describe('code-sign-in instructors keep the LMS-linked rows they created', () => {
  it('reads and writes their own adopted or synced row', () => {
    expect(canAccessAssignment(codeInstructor, false, adopted, [], 'read')).toBe(true)
    expect(canAccessAssignment(codeInstructor, false, adopted, [], 'write')).toBe(true)
  })

  it('gets nothing on an LMS row someone else created', () => {
    expect(canAccessAssignment(codeInstructor, false, { ...adopted, createdBy: 'someone' }, [], 'read')).toBe(false)
  })

  it('does not bring back first-toucher ownership for LTI identities', () => {
    expect(canAccessAssignment(ltiInstructor, false, { ...adopted, createdBy: 'li' }, [], 'read')).toBe(false)
  })

  it('a code-sign-in student-role user never passes', () => {
    expect(canAccessAssignment({ ...codeInstructor, role: 'student' }, false, adopted, [], 'read')).toBe(false)
  })

  it('recognises only the instr_ prefix', () => {
    expect(isCodeSignInInstructor(codeInstructor)).toBe(true)
    expect(isCodeSignInInstructor(ltiInstructor)).toBe(false)
    expect(isCodeSignInInstructor({ handle: 'instructor' })).toBe(false)
    expect(isCodeSignInInstructor({ handle: 'instrX_abc' })).toBe(false)
  })
})
