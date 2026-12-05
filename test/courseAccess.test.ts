import { describe, expect, it } from 'vitest'
import {
  canAccessAssignment,
  isLmsLinked,
  membershipTtlMs,
  studentListsAssignment,
  type AccessAssignment,
  type AccessMembership,
} from '../server/lib/courseAccess'

/**
 * Course-scoped assignment access (security audit: "first toucher owns it").
 * Standalone assignments stay creator-owned; LMS-linked ones belong to their
 * course's instructors and TAs as recorded by LTI launches, never to whoever
 * launched or synced first, and never through the host-wide users.role.
 */
const NOW = Date.parse('2026-11-17T12:00:00Z')
const DAY = 86_400_000
const TTL = 180 * DAY
const instructor = { id: 'u-teacher', handle: 'lti_teacher', role: 'instructor' }
const studentNowInstructorElsewhere = { id: 'u-student', handle: 'lti_student', role: 'instructor' }
const member = (over: Partial<AccessMembership> = {}): AccessMembership => ({
  contextId: 'ctx-A', canvasCourseId: 101, role: 'instructor', lastLaunchAt: new Date(NOW - DAY), ...over,
})
const standalone: AccessAssignment = { createdBy: 'u-teacher' }
const launchMaterialized: AccessAssignment = { createdBy: 'u-student', ltiResourceLinkId: 'rl-1', ltiContextId: 'ctx-A', canvasAssignmentId: 9, canvasCourseId: 101 }
const syncedOnly: AccessAssignment = { createdBy: 'u-student', canvasAssignmentId: 10, canvasCourseId: 101 }
const contextOnly: AccessAssignment = { createdBy: 'u-student', ltiResourceLinkId: 'rl-2', ltiContextId: 'ctx-A' }
const noCourseKey: AccessAssignment = { createdBy: 'u-teacher', ltiResourceLinkId: 'rl-3' }
const can = (user: typeof instructor, a: AccessAssignment, ms: AccessMembership[], mode: 'read' | 'write' = 'read', admin = false) =>
  canAccessAssignment(user, admin, a, ms, mode, NOW, TTL)

describe('course-scoped assignment access', () => {
  it('admin is always allowed; a student never is', () => {
    expect(can(instructor, launchMaterialized, [], 'write', true)).toBe(true)
    expect(can({ ...instructor, role: 'student' }, standalone, [member()])).toBe(false)
    expect(can({ ...instructor, role: 'student' }, launchMaterialized, [member()])).toBe(false)
  })

  it('standalone assignments stay with their creator', () => {
    expect(can(instructor, standalone, [])).toBe(true)
    expect(can(instructor, standalone, [], 'write')).toBe(true)
    expect(can({ ...instructor, id: 'other' }, standalone, [member()])).toBe(false)
  })

  it('an LMS row created by a student launch is not theirs, even once their global role is instructor', () => {
    expect(can(studentNowInstructorElsewhere, launchMaterialized, [])).toBe(false)
    expect(can(studentNowInstructorElsewhere, launchMaterialized, [member({ role: 'student' })])).toBe(false)
    // ...but they do see it if they really teach that course.
    expect(can(studentNowInstructorElsewhere, launchMaterialized, [member()])).toBe(true)
  })

  it('every instructor of the course reads it, matched by context id or by Canvas course id alone', () => {
    expect(can(instructor, launchMaterialized, [member()])).toBe(true)
    expect(can(instructor, syncedOnly, [member({ contextId: 'ctx-other-name' })])).toBe(true)
    expect(can(instructor, contextOnly, [member({ canvasCourseId: null })])).toBe(true)
    expect(can(instructor, contextOnly, [member({ contextId: 'ctx-B', canvasCourseId: 101 })])).toBe(false)
  })

  it('TAs read but cannot change settings; instructors can', () => {
    const ta = [member({ role: 'ta' })]
    expect(can(instructor, launchMaterialized, ta, 'read')).toBe(true)
    expect(can(instructor, launchMaterialized, ta, 'write')).toBe(false)
    expect(can(instructor, launchMaterialized, [member()], 'write')).toBe(true)
  })

  it('designers and students of the course get no access to student work', () => {
    expect(can(instructor, launchMaterialized, [member({ role: 'designer' })])).toBe(false)
    expect(can(instructor, launchMaterialized, [member({ role: 'student' })])).toBe(false)
  })

  it('a membership from another course does not match', () => {
    expect(can(instructor, launchMaterialized, [member({ contextId: 'ctx-B', canvasCourseId: 202 })])).toBe(false)
  })

  it('a stale staff membership lapses; a fresh launch restores it', () => {
    expect(can(instructor, launchMaterialized, [member({ lastLaunchAt: new Date(NOW - TTL - DAY) })])).toBe(false)
    expect(can(instructor, launchMaterialized, [member({ lastLaunchAt: new Date(NOW - TTL + DAY) })])).toBe(true)
  })

  it('an LMS row with no course key is admin-only, not its first launcher’s', () => {
    expect(isLmsLinked(noCourseKey)).toBe(true)
    expect(can(instructor, noCourseKey, [member()])).toBe(false)
    expect(can(instructor, noCourseKey, [], 'read', true)).toBe(true)
  })

  it('reads the TTL from MEMBERSHIP_TTL_DAYS with a safe default', () => {
    expect(membershipTtlMs({})).toBe(TTL)
    expect(membershipTtlMs({ MEMBERSHIP_TTL_DAYS: '30' })).toBe(30 * DAY)
    expect(membershipTtlMs({ MEMBERSHIP_TTL_DAYS: 'nonsense' })).toBe(TTL)
    expect(membershipTtlMs({ MEMBERSHIP_TTL_DAYS: '-4' })).toBe(TTL)
  })
})

describe('student assignment list scoping', () => {
  const mine = [{ contextId: 'ctx-A', canvasCourseId: 101 }]
  it('lists a course’s assignments only to students of that course', () => {
    expect(studentListsAssignment(launchMaterialized, mine, false)).toBe(true)
    expect(studentListsAssignment(syncedOnly, mine, false)).toBe(true)
    expect(studentListsAssignment(launchMaterialized, [{ contextId: 'ctx-B', canvasCourseId: 202 }], false)).toBe(false)
    expect(studentListsAssignment(launchMaterialized, [], false)).toBe(false)
  })
  it('always lists an assignment the student already has an attempt on', () => {
    expect(studentListsAssignment(launchMaterialized, [], true)).toBe(true)
    expect(studentListsAssignment(standalone, [], true)).toBe(true)
  })
  it('does not list standalone assignments host-wide', () => {
    expect(studentListsAssignment(standalone, mine, false)).toBe(false)
  })
})
