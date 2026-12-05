/**
 * LTI 1.3 / LTI Advantage core — the standards-based successor to the LTI 1.1
 * launch in routes/lti.ts. This is the security-critical, framework-agnostic
 * layer: the tool's signing keypair, the public JWKS it advertises, and the
 * verification of the platform's id_token (an RS256 JWT) on launch.
 *
 * Why 1.3 over 1.1: 1.1 uses a shared secret + OAuth 1.0a HMAC and carries no
 * roster channel, so we bolt on a REST admin token for the roster ("not
 * started" counts). 1.1's grade channel (Basic Outcomes) exists but is not
 * built here, so there is no gradebook write-back today. 1.3 replaces the
 * shared secret with asymmetric RS256 (the platform signs, we verify against
 * its rotating JWKS — nothing secret is shared), and unlocks LTI Advantage:
 * NRPS (official roster) and AGS (grade passback). It requires an account-level
 * Developer Key, which only a Canvas admin can create — see LTI13_RUNBOOK.md.
 *
 * This module is pure and unit-tested (test/lti13.test.ts); the Express wiring
 * lives in routes/lti13.ts and is mounted only when LTI13_ENABLED=1.
 */
import {
  importPKCS8,
  importSPKI,
  exportJWK,
  jwtVerify,
  createRemoteJWKSet,
  calculateJwkThumbprint,
  type JWTPayload,
} from 'jose'
import { roleToAppRole } from './ltiRoles'

const ALG = 'RS256'
/** Stable key id for our public key in the advertised JWKS. */
export const TOOL_KID = process.env.LTI13_KID || 'drafttrace-1'

/** The tool's RSA private key (PEM/PKCS8 in env). Returns null when unconfigured. */
async function toolPrivateKey() {
  const pem = process.env.LTI13_PRIVATE_KEY
  if (!pem) return null
  return importPKCS8(pem.replace(/\\n/g, '\n'), ALG)
}
async function toolPublicKey() {
  const pem = process.env.LTI13_PUBLIC_KEY
  if (!pem) return null
  return importSPKI(pem.replace(/\\n/g, '\n'), ALG)
}

/** The JWKS document to expose at /.well-known/jwks.json for the platform. */
export async function toolJwks(): Promise<{ keys: Record<string, unknown>[] }> {
  const pub = await toolPublicKey()
  if (!pub) return { keys: [] }
  const jwk = await exportJWK(pub)
  jwk.use = 'sig'
  jwk.alg = ALG
  jwk.kid = TOOL_KID
  return { keys: [{ ...jwk }] }
}

export type LaunchClaims = {
  sub: string
  name?: string
  email?: string
  roles: string[]
  isInstructor: boolean
  deploymentId: string
  contextId?: string
  contextTitle?: string
  /** Canvas custom vars we map to assignments (set in the Developer Key config). */
  canvasCourseId?: string
  canvasAssignmentId?: string
  resourceLinkId?: string
  /** Advantage service endpoints, when the scopes were granted. */
  nrpsUrl?: string
  agsLineItemsUrl?: string
  raw: JWTPayload
}

const CLAIM = {
  msgType: 'https://purl.imsglobal.org/spec/lti/claim/message_type',
  version: 'https://purl.imsglobal.org/spec/lti/claim/version',
  deployment: 'https://purl.imsglobal.org/spec/lti/claim/deployment_id',
  roles: 'https://purl.imsglobal.org/spec/lti/claim/roles',
  context: 'https://purl.imsglobal.org/spec/lti/claim/context',
  resourceLink: 'https://purl.imsglobal.org/spec/lti/claim/resource_link',
  custom: 'https://purl.imsglobal.org/spec/lti/claim/custom',
  nrps: 'https://purl.imsglobal.org/spec/lti-nrps/claim/namesroleservice',
  ags: 'https://purl.imsglobal.org/spec/lti-ags/claim/endpoint',
} as const


/** Per-issuer remote JWKS, cached (jose honors Cache-Control + rotates on miss). */
const platformJwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>()
function platformJwks(jwksUrl: string) {
  let jwks = platformJwksCache.get(jwksUrl)
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(jwksUrl))
    platformJwksCache.set(jwksUrl, jwks)
  }
  return jwks
}

/**
 * Verify a platform id_token and extract launch claims. Throws on any failure
 * (bad signature, wrong audience, expired, replayed nonce, wrong deployment).
 * `getKey` is injected so tests can supply a local key set.
 */
export async function verifyLaunch(
  idToken: string,
  opts: {
    issuer: string
    clientId: string
    deploymentId: string
    jwksUrl: string
    /** Validate the nonce was one we issued and hasn't been used. */
    consumeNonce: (nonce: string) => boolean
    /** test seam: override the key resolver */
    keyResolver?: Parameters<typeof jwtVerify>[1]
  },
): Promise<LaunchClaims> {
  const keys = opts.keyResolver ?? platformJwks(opts.jwksUrl)
  const { payload } = await jwtVerify(idToken, keys, {
    issuer: opts.issuer,
    audience: opts.clientId,
    algorithms: [ALG],
    clockTolerance: 60,
  })
  if (payload[CLAIM.version] !== '1.3.0') throw new Error('lti: not a 1.3 launch')
  if (payload[CLAIM.deployment] !== opts.deploymentId) throw new Error('lti: deployment mismatch')
  const nonce = payload.nonce
  if (typeof nonce !== 'string' || !opts.consumeNonce(nonce)) throw new Error('lti: bad/replayed nonce')

  const roles = (payload[CLAIM.roles] as string[] | undefined) ?? []
  const context = payload[CLAIM.context] as { id?: string; title?: string } | undefined
  const resourceLink = payload[CLAIM.resourceLink] as { id?: string } | undefined
  const custom = (payload[CLAIM.custom] as Record<string, string> | undefined) ?? {}
  const nrps = payload[CLAIM.nrps] as { context_memberships_url?: string } | undefined
  const ags = payload[CLAIM.ags] as { lineitems?: string } | undefined

  return {
    sub: String(payload.sub),
    name: payload.name as string | undefined,
    email: payload.email as string | undefined,
    roles,
    // Course-context roles only, the same mapping as LTI 1.1: an institution
    // Faculty/Staff/Administrator affiliation must not make a course Learner
    // an instructor (that matched before and would have reopened the 1.1
    // escalation when LTI 1.3 is switched on).
    isInstructor: roleToAppRole(roles) === 'instructor',
    deploymentId: opts.deploymentId,
    contextId: context?.id,
    contextTitle: context?.title,
    canvasCourseId: custom.canvas_course_id,
    canvasAssignmentId: custom.canvas_assignment_id,
    resourceLinkId: resourceLink?.id,
    nrpsUrl: nrps?.context_memberships_url,
    agsLineItemsUrl: ags?.lineitems,
    raw: payload,
  }
}

export { toolPrivateKey, calculateJwkThumbprint }
