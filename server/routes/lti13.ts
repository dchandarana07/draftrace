/**
 * LTI 1.3 / Advantage launch routes — the OIDC handshake + JWKS endpoint that
 * sit on top of the verified core in lib/lti13.ts. DORMANT by default: index.ts
 * mounts this only when LTI13_ENABLED=1, so the working LTI 1.1 path is never
 * disturbed. Wiring it live requires a Canvas Developer Key (admin) — see
 * LTI13_RUNBOOK.md. The id_token verification is unit-tested (test/lti13.test.ts);
 * this file is the standard OIDC plumbing around it.
 *
 *   GET  /api/lti13/jwks.json   public keys for the platform
 *   GET  /api/lti13/login       OIDC third-party initiation → redirect to Canvas
 *   POST /api/lti13/launch      Canvas posts the id_token → verify → session
 */
import { Router, raw } from 'express'
import crypto from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { issueUserCookie } from '../middleware/currentUser'
import { toolJwks, verifyLaunch } from '../lib/lti13'
import { contextRole } from '../lib/ltiRoles'
import { launchCourse, recordLaunchMembership } from '../lib/courseMembership'
import { membershipMatches } from '../lib/courseAccess'
import { ownsAssignment } from '../lib/assignmentAccess'
import { sendHandoff, visibleTitle } from '../lib/codeHandoff'

const router = Router()
const APP_BASE = process.env.LTI_APP_BASE ?? ''
const REDIRECT_URI = `${APP_BASE}/api/lti13/launch`

const LTI_COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'none' as const,
  secure: true,
  signed: true,
  maxAge: 1000 * 60 * 60 * 12,
}

// One-time OIDC state+nonce store (5-min TTL). In a multi-instance deploy this
// moves to Redis; in-memory is correct for single-instance and fails safe.
const pending = new Map<string, { nonce: string; exp: number }>()
function freshState(): { state: string; nonce: string } {
  const state = crypto.randomBytes(16).toString('hex')
  const nonce = crypto.randomBytes(16).toString('hex')
  pending.set(state, { nonce, exp: Date.now() + 5 * 60_000 })
  return { state, nonce }
}
function takeNonceFor(state: string): string | null {
  const p = pending.get(state)
  pending.delete(state)
  if (!p || p.exp < Date.now()) return null
  return p.nonce
}

async function deploymentFor(issuer: string, clientId: string) {
  return (
    await db
      .select()
      .from(schema.lti13Deployments)
      .where(
        and(eq(schema.lti13Deployments.issuer, issuer), eq(schema.lti13Deployments.clientId, clientId)),
      )
      .limit(1)
  )[0]
}

router.get('/jwks.json', async (_req, res) => {
  res.json(await toolJwks())
})

/** OIDC third-party initiation: Canvas hits this first; we bounce to its auth. */
router.get('/login', async (req, res) => {
  const issuer = String(req.query.iss ?? '')
  const clientId = String(req.query.client_id ?? '')
  const loginHint = String(req.query.login_hint ?? '')
  const messageHint = String(req.query.lti_message_hint ?? '')
  const dep = await deploymentFor(issuer, clientId)
  if (!dep || !loginHint) {
    res.status(400).send('Unknown LTI 1.3 platform or missing login_hint')
    return
  }
  const { state, nonce } = freshState()
  const url = new URL(dep.authLoginUrl)
  url.search = new URLSearchParams({
    scope: 'openid',
    response_type: 'id_token',
    response_mode: 'form_post',
    prompt: 'none',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    login_hint: loginHint,
    lti_message_hint: messageHint,
    state,
    nonce,
  }).toString()
  res.redirect(url.toString())
})

/** Canvas posts the signed id_token here. Verify, map, set the app cookie. */
router.post('/launch', raw({ type: '*/*', limit: '512kb' }), async (req, res) => {
  const params = new URLSearchParams((req.body as Buffer).toString('utf8'))
  const idToken = params.get('id_token') ?? ''
  const state = params.get('state') ?? ''
  const expectedNonce = takeNonceFor(state)
  if (!idToken || !expectedNonce) {
    res.status(401).send('Missing/expired OIDC state')
    return
  }

  // Decode the issuer/aud unsafely just to look up the deployment, then verify
  // the signature against that deployment's JWKS (the verify is authoritative).
  let issuer = ''
  let clientId = ''
  try {
    const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString())
    issuer = String(claims.iss)
    clientId = Array.isArray(claims.aud) ? String(claims.aud[0]) : String(claims.aud)
  } catch {
    res.status(400).send('Malformed id_token')
    return
  }
  const dep = await deploymentFor(issuer, clientId)
  if (!dep) {
    res.status(401).send('Unknown deployment')
    return
  }

  let claims
  try {
    claims = await verifyLaunch(idToken, {
      issuer: dep.issuer,
      clientId: dep.clientId,
      deploymentId: dep.deploymentId,
      jwksUrl: dep.jwksUrl,
      consumeNonce: (n) => n === expectedNonce,
    })
  } catch (err) {
    res.status(401).send(`LTI 1.3 verification failed: ${(err as Error).message}`)
    return
  }

  // Map to a user (keyed by the stable LTI 1.3 sub — distinct from the 1.1 id).
  const role = claims.isInstructor ? 'instructor' : 'student'
  const name = claims.name?.trim() || `Canvas user ${claims.sub.slice(0, 8)}`
  const ltiKey = `lti13_${claims.sub}`
  let user = (
    await db.select().from(schema.users).where(eq(schema.users.ltiUserId, ltiKey)).limit(1)
  )[0]
  if (!user) {
    // Unique handle = slug + short hash of the full sub, so two distinct Canvas
    // users can't collide on the unique `handle` column (which 500'd the launch).
    const base = ltiKey.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24)
    const suffix = crypto.createHash('sha256').update(ltiKey).digest('hex').slice(0, 7)
    const handle = `${base}_${suffix}`.slice(0, 32)
    await db.insert(schema.users).values({ handle, name, role, ltiUserId: ltiKey }).onConflictDoNothing()
    user = (await db.select().from(schema.users).where(eq(schema.users.ltiUserId, ltiKey)).limit(1))[0]
  } else if (user.role !== role || user.name !== name) {
    user = (
      await db.update(schema.users).set({ role, name }).where(eq(schema.users.id, user.id)).returning()
    )[0]
  }

  // Course membership, same model as LTI 1.1 (see routes/lti.ts): the role
  // in THIS course, from this verified id_token, scopes LMS-linked access.
  const courseRole = contextRole(claims.roles)
  const course = launchCourse(claims.contextId, claims.canvasCourseId)
  if (course) await recordLaunchMembership(user.id, course, courseRole)

  // Resolve the assignment (synced canvas id), same model as 1.1.
  let assignmentId: string | null = null
  const cAid = Number(claims.canvasAssignmentId)
  if (Number.isFinite(cAid) && cAid > 0) {
    assignmentId =
      (
        await db
          .select({ id: schema.assignments.id })
          .from(schema.assignments)
          .where(eq(schema.assignments.canvasAssignmentId, cAid))
          .limit(1)
      )[0]?.id ?? null
  }

  issueUserCookie(res, user, LTI_COOKIE_OPTS)

  // Coding assignments, as in LTI 1.1 (routes/lti.ts): the workspace never
  // runs inside the LMS frame, so a student gets the hand-off page
  // (lib/codeHandoff.ts) and the course's instructors and TAs get the roster.
  // The row above is found by its Canvas id alone, so it is treated as a
  // coding assignment only when it is THIS launch's course's (same context or
  // Canvas course), or the person already has an attempt in it: the hand-off
  // ticket opens the workspace with no further course check. Otherwise the
  // launch goes on as before.
  if (assignmentId) {
    const [target] = await db
      .select({
        id: schema.assignments.id, title: schema.assignments.title, mode: schema.assignments.mode,
        published: schema.assignments.published, unlockAt: schema.assignments.unlockAt, lockAt: schema.assignments.lockAt,
        ltiContextId: schema.assignments.ltiContextId, canvasCourseId: schema.assignments.canvasCourseId,
        ltiResourceLinkId: schema.assignments.ltiResourceLinkId, canvasAssignmentId: schema.assignments.canvasAssignmentId,
        createdBy: schema.assignments.createdBy,
      })
      .from(schema.assignments)
      .where(eq(schema.assignments.id, assignmentId))
      .limit(1)
    const isCode = target?.mode === 'code' &&
      (await db.select({ id: schema.codeConfigs.assignmentId }).from(schema.codeConfigs)
        .where(eq(schema.codeConfigs.assignmentId, assignmentId)).limit(1)).length > 0
    if (target && isCode) {
      const mine = (await db.select({ id: schema.codeAttempts.id }).from(schema.codeAttempts)
        .where(and(eq(schema.codeAttempts.userId, user.id), eq(schema.codeAttempts.assignmentId, target.id))).limit(1)).length > 0
      const ofThisCourse = course != null && membershipMatches(course, target)
      if (role === 'instructor') {
        if (ofThisCourse && (courseRole === 'instructor' || courseRole === 'ta')) {
          res.redirect(`${APP_BASE}/instructor/code/${encodeURIComponent(target.id)}`)
          return
        }
      } else if (ofThisCourse || mine) {
        const owner = await ownsAssignment(user, target.id)
        sendHandoff(res, user.id, { id: target.id, title: visibleTitle(target, mine, owner) })
        return
      } else {
        // Another course's coding assignment: never handed off from here.
        assignmentId = null
      }
    }
  }

  const dest =
    role === 'instructor'
      ? `${APP_BASE}/instructor`
      : assignmentId
        ? `${APP_BASE}/?assignment=${encodeURIComponent(assignmentId)}`
        : `${APP_BASE}/`
  res.redirect(dest)
})

export default router
