/**
 * LTI 1.3 best practice sends a sub-role together with its principal role, so a
 * TA arrives as [membership#Instructor, membership/Instructor#TeachingAssistant].
 * The principal only restates the sub-role: such a launch is a TA (read-only),
 * not an instructor with write and delete rights.
 */
import { describe, expect, it } from 'vitest'
import { contextRole } from '../server/lib/ltiRoles'

const L = 'http://purl.imsglobal.org/vocab/lis/v2/'

describe('contextRole with Instructor sub-roles', () => {
  it('a TA sub-role sent with its principal Instructor role is a TA', () => {
    expect(contextRole([L + 'membership#Instructor', L + 'membership/Instructor#TeachingAssistant'])).toBe('ta')
    expect(contextRole([L + 'membership/Instructor#TeachingAssistant', L + 'membership#Instructor'])).toBe('ta')
    expect(contextRole([L + 'membership#Instructor', L + 'membership/Instructor#TeachingAssistant', L + 'institution/person#Faculty'])).toBe('ta')
  })

  it('the LTI 1.1 sub-role form behaves the same way', () => {
    expect(contextRole('urn:lti:role:ims/lis/Instructor,urn:lti:role:ims/lis/Instructor/TeachingAssistant')).toBe('ta')
    expect(contextRole('Instructor,urn:lti:role:ims/lis/Instructor/TeachingAssistant')).toBe('ta')
  })

  it('other Instructor sub-roles still make an instructor', () => {
    expect(contextRole([L + 'membership#Instructor', L + 'membership/Instructor#PrimaryInstructor'])).toBe('instructor')
    expect(contextRole([L + 'membership#Instructor', L + 'membership/Instructor#Lecturer'])).toBe('instructor')
    expect(contextRole([L + 'membership#Instructor'])).toBe('instructor')
  })

  it('a principal TeachingAssistant role in LTI 1.1 is a separate role, so Instructor plus it stays instructor', () => {
    expect(contextRole('urn:lti:role:ims/lis/TeachingAssistant,urn:lti:role:ims/lis/Instructor')).toBe('instructor')
    expect(contextRole('Instructor,urn:lti:role:ims/lis/TeachingAssistant')).toBe('instructor')
  })

  it('a TA sub-role with a Learner role is a TA', () => {
    expect(contextRole([L + 'membership#Learner', L + 'membership/Instructor#TeachingAssistant'])).toBe('ta')
  })
})
