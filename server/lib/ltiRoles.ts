/**
 * Pure LTI role → app role mapping (no DB / side effects, so it is unit-testable
 * in isolation).
 *
 * Only COURSE-CONTEXT roles count. LTI institution and system roles describe
 * who the person is org-wide (`urn:lti:instrole:...`, `urn:lti:sysrole:...`,
 * and in LTI 1.3 `.../lis/v2/institution/person#...` and
 * `.../lis/v2/system/person#...`). They MUST NOT promote a course Learner to
 * instructor — that was a privilege-escalation path (a Faculty member enrolled
 * as a student in a course could otherwise read the whole class's provenance).
 * We strip them and match only the context roles that remain.
 *
 * Accepts the LTI 1.1 comma-separated `roles` string or the LTI 1.3 roles
 * claim array.
 */

/** The person's role in ONE course (LTI context), as recorded in course_memberships. */
export type ContextRole = 'instructor' | 'ta' | 'designer' | 'student'

const ORG_WIDE_ROLE = /instrole|sysrole|\/institution\/|\/system\//i
// TA is checked before Instructor: LTI encodes it as a sub-role of Instructor
// ("urn:lti:role:ims/lis/Instructor/TeachingAssistant",
//  ".../membership/Instructor#TeachingAssistant").
const TA_ROLE = /teachingassistant|(^|[^a-z])ta([^a-z]|$)/i
const INSTRUCTOR_ROLE = /instructor|teacher/i
const DESIGNER_ROLE = /content\s*developer/i
// A sub-role of Instructor: LTI 1.3 ".../membership/Instructor#X", LTI 1.1
// "urn:lti:role:ims/lis/Instructor/X".
const INSTRUCTOR_SUBROLE = /membership\/instructor#|ims\/lis\/instructor\//i
// The bare principal Instructor role: LTI 1.3 ".../membership#Instructor",
// LTI 1.1 "urn:lti:role:ims/lis/Instructor", or the short "Instructor".
const INSTRUCTOR_PRINCIPAL = /^(?:.*membership#|urn:lti:role:ims\/lis\/)?instructor$/i

function contextRoleList(roles: string | readonly string[] | undefined): string[] {
  if (!roles) return []
  const list = typeof roles === 'string' ? roles.split(',') : roles
  return list.map((r) => String(r).trim()).filter((r) => r && !ORG_WIDE_ROLE.test(r))
}

/**
 * The launch's role in its course. A person who carries several context roles
 * gets the strongest: instructor > ta > designer > student.
 *
 * `designer` (LTI ContentDeveloper, Canvas "Designer") builds course content
 * but does not see student submissions in Canvas by default, so it grants no
 * access to student writing here either (see courseAccess.ts).
 */
export function contextRole(roles: string | readonly string[] | undefined): ContextRole {
  let list = contextRoleList(roles)
  // LTI best practice sends the principal role with any sub-role, so a TA
  // arrives as [membership#Instructor, membership/Instructor#TeachingAssistant].
  // When an Instructor sub-role is present the principal only restates it, so
  // the sub-role decides (TeachingAssistant → ta; PrimaryInstructor → instructor).
  // A 1.1 "urn:lti:role:ims/lis/TeachingAssistant" is a principal role of its
  // own, not a sub-role, so Instructor plus it stays instructor.
  if (list.some((r) => INSTRUCTOR_SUBROLE.test(r))) list = list.filter((r) => !INSTRUCTOR_PRINCIPAL.test(r))
  // A role is TA when it names the TA sub-role; plain Instructor otherwise.
  if (list.some((r) => INSTRUCTOR_ROLE.test(r) && !TA_ROLE.test(r))) return 'instructor'
  if (list.some((r) => TA_ROLE.test(r))) return 'ta'
  if (list.some((r) => DESIGNER_ROLE.test(r))) return 'designer'
  return 'student'
}

/**
 * The host-wide app role a launch signs the person in with. Any teaching role
 * in THIS course opens the instructor pages; what those pages may show is
 * decided per course by course_memberships, never by this value.
 */
export function roleToAppRole(roles: string | readonly string[] | undefined): 'instructor' | 'student' {
  return contextRole(roles) === 'student' ? 'student' : 'instructor'
}

/**
 * What an LTI 1.1 launch points at:
 *
 *   'canvas-assignment' — Canvas names the assignment (custom_canvas_assignment_id).
 *   'canvas-other'      — any other Canvas placement (course navigation, a
 *                         module link): no assignment is bound; students pick
 *                         from their list, instructors land on the dashboard.
 *   'resource-link'     — any other LMS (Moodle, Blackboard, D2L, Sakai...):
 *                         in plain LTI 1.1 a link IS an assignment, keyed by
 *                         resource_link_id.
 *   'none'              — nothing to bind.
 */
export type LaunchShape = 'canvas-assignment' | 'canvas-other' | 'resource-link' | 'none'

export function launchShape(params: Record<string, string | undefined>): LaunchShape {
  const canvasAssignmentId = Number(params.custom_canvas_assignment_id)
  if (Number.isSafeInteger(canvasAssignmentId) && canvasAssignmentId > 0) return 'canvas-assignment'
  const isCanvas =
    params.tool_consumer_info_product_family_code?.toLowerCase() === 'canvas' ||
    Object.keys(params).some((k) => k.startsWith('custom_canvas_'))
  if (isCanvas) return 'canvas-other'
  return params.resource_link_id?.trim() ? 'resource-link' : 'none'
}
