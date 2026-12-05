import { describe, it, expect } from 'vitest'
import { contextRole, roleToAppRole } from '../server/lib/ltiRoles'

/**
 * Regression tests for the LTI 1.1 role-escalation fix (audit finding
 * "Role escalation: institution-level roles promote a course-Learner to
 * instructor"). Only course-CONTEXT teaching roles may grant instructor;
 * institution roles (urn:lti:instrole:...) must not.
 */
describe('roleToAppRole — course-context roles only', () => {
  it('grants instructor for a course-context Instructor role', () => {
    expect(roleToAppRole('urn:lti:role:ims/lis/Instructor')).toBe('instructor')
    expect(roleToAppRole('Instructor')).toBe('instructor')
  })

  it('grants instructor for TeachingAssistant / ContentDeveloper (context)', () => {
    expect(roleToAppRole('urn:lti:role:ims/lis/TeachingAssistant')).toBe('instructor')
    expect(roleToAppRole('urn:lti:role:ims/lis/ContentDeveloper')).toBe('instructor')
  })

  it('does NOT escalate a course Learner who is institution Faculty/Staff/Admin', () => {
    // The escalation bug: a person who is Faculty org-wide but a Learner in THIS
    // course was promoted to instructor and could read the whole class.
    expect(
      roleToAppRole(
        'urn:lti:instrole:ims/lis/Faculty,urn:lti:role:ims/lis/Learner,Learner',
      ),
    ).toBe('student')
    expect(roleToAppRole('urn:lti:instrole:ims/lis/Administrator,Learner')).toBe('student')
    expect(roleToAppRole('urn:lti:instrole:ims/lis/Staff,Learner')).toBe('student')
    // A bare institution Instructor affiliation with a course Learner role → student.
    expect(
      roleToAppRole('urn:lti:instrole:ims/lis/Instructor,urn:lti:role:ims/lis/Learner'),
    ).toBe('student')
  })

  it('treats a plain Learner and empty/undefined as student', () => {
    expect(roleToAppRole('urn:lti:role:ims/lis/Learner')).toBe('student')
    expect(roleToAppRole('Learner')).toBe('student')
    expect(roleToAppRole('')).toBe('student')
    expect(roleToAppRole(undefined)).toBe('student')
  })

  it('does not treat Mentor (observer) as instructor', () => {
    expect(roleToAppRole('urn:lti:role:ims/lis/Mentor')).toBe('student')
  })

  it('maps LTI 1.3 role URIs and drops 1.3 institution/system roles too', () => {
    expect(roleToAppRole(['http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor'])).toBe('instructor')
    expect(
      roleToAppRole([
        'http://purl.imsglobal.org/vocab/lis/v2/institution/person#Instructor',
        'http://purl.imsglobal.org/vocab/lis/v2/institution/person#Faculty',
        'http://purl.imsglobal.org/vocab/lis/v2/system/person#Administrator',
        'http://purl.imsglobal.org/vocab/lis/v2/membership#Learner',
      ]),
    ).toBe('student')
  })

  it('still grants instructor when a real teacher carries both instrole and context Instructor', () => {
    // Canvas sends both for an actual teacher; the context role must win.
    expect(
      roleToAppRole(
        'urn:lti:instrole:ims/lis/Instructor,urn:lti:role:ims/lis/Instructor,Instructor',
      ),
    ).toBe('instructor')
  })
})

/**
 * The per-course role recorded in course_memberships. It decides what a
 * person may see in THAT course, so it must never come from an org-wide role.
 */
describe('contextRole — the role in this one course', () => {
  it('distinguishes instructor, TA, designer and student', () => {
    expect(contextRole('urn:lti:role:ims/lis/Instructor')).toBe('instructor')
    expect(contextRole('Instructor')).toBe('instructor')
    expect(contextRole('urn:lti:role:ims/lis/TeachingAssistant')).toBe('ta')
    expect(contextRole('urn:lti:role:ims/lis/Instructor/TeachingAssistant')).toBe('ta')
    expect(contextRole(['http://purl.imsglobal.org/vocab/lis/v2/membership/Instructor#TeachingAssistant'])).toBe('ta')
    expect(contextRole('urn:lti:role:ims/lis/ContentDeveloper')).toBe('designer')
    expect(contextRole('Learner')).toBe('student')
    expect(contextRole('urn:lti:role:ims/lis/Mentor')).toBe('student')
    expect(contextRole(undefined)).toBe('student')
  })

  it('strips institution Faculty and other org-wide roles to student', () => {
    expect(contextRole('urn:lti:instrole:ims/lis/Faculty,urn:lti:role:ims/lis/Learner')).toBe('student')
    expect(contextRole('urn:lti:instrole:ims/lis/Instructor,Learner')).toBe('student')
    expect(contextRole('urn:lti:sysrole:ims/lis/SysAdmin,Learner')).toBe('student')
    expect(contextRole(['http://purl.imsglobal.org/vocab/lis/v2/institution/person#Faculty'])).toBe('student')
  })

  it('gives a person with several course roles the strongest one', () => {
    expect(contextRole('urn:lti:role:ims/lis/TeachingAssistant,urn:lti:role:ims/lis/Instructor')).toBe('instructor')
    expect(contextRole('urn:lti:role:ims/lis/ContentDeveloper,urn:lti:role:ims/lis/TeachingAssistant')).toBe('ta')
  })
})
