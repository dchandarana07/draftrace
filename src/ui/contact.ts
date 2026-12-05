/**
 * Where public demo visitors go to ask for the full analysis of their own
 * writing. The address is a deployment setting (DEMO_CONTACT_EMAIL on the
 * server, sent to the page by GET /api/auth/me as `contactEmail`); none is
 * built in. Without one the demo shows no contact link.
 */
export function demoRequestMailto(contactEmail: string): string {
  return (
    `mailto:${contactEmail}?subject=${encodeURIComponent('DraftTrace live demo request')}` +
    `&body=${encodeURIComponent(
      "Hi,\n\nI tried the DraftTrace demo and would like a live walkthrough, including the instructor analysis of my own writing.\n\nName:\nInstitution / course:\nWhat I'd like to see:\n",
    )}`
  )
}
