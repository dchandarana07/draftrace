import { describe, it, expect } from 'vitest'
import { generateKeyPair, SignJWT } from 'jose'
import { verifyLaunch } from '../server/lib/lti13'

const ISS = 'https://canvas.test.instructure.com'
const CLIENT = 'client-123'
const DEPLOY = 'deploy-abc'
const V = 'https://purl.imsglobal.org/spec/lti/claim/version'
const D = 'https://purl.imsglobal.org/spec/lti/claim/deployment_id'
const ROLES = 'https://purl.imsglobal.org/spec/lti/claim/roles'
const CUSTOM = 'https://purl.imsglobal.org/spec/lti/claim/custom'

async function setup() {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const sign = (claims: Record<string, unknown>, opts: { exp?: string; aud?: string; iss?: string } = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'drafttrace-1' })
      .setIssuedAt()
      .setIssuer(opts.iss ?? ISS)
      .setAudience(opts.aud ?? CLIENT)
      .setExpirationTime(opts.exp ?? '5m')
      .sign(privateKey)
  return { publicKey, privateKey, sign }
}

const baseClaims = (nonce: string) => ({
  nonce,
  sub: 'canvas-user-9',
  name: 'Test Student',
  [V]: '1.3.0',
  [D]: DEPLOY,
  [ROLES]: ['http://purl.imsglobal.org/vocab/lis/v2/membership#Learner'],
  [CUSTOM]: { canvas_course_id: '1001', canvas_assignment_id: '2002' },
})

const verifyOpts = (publicKey: unknown, nonceOk = true) => ({
  issuer: ISS,
  clientId: CLIENT,
  deploymentId: DEPLOY,
  jwksUrl: 'https://unused.test/jwks',
  consumeNonce: () => nonceOk,
  keyResolver: (async () => publicKey) as never, // local key, no network
})

describe('LTI 1.3 verifyLaunch', () => {
  it('accepts a well-formed, signed id_token and extracts claims', async () => {
    const { publicKey, sign } = await setup()
    const token = await sign(baseClaims('n1'))
    const claims = await verifyLaunch(token, verifyOpts(publicKey))
    expect(claims.sub).toBe('canvas-user-9')
    expect(claims.isInstructor).toBe(false)
    expect(claims.canvasCourseId).toBe('1001')
    expect(claims.canvasAssignmentId).toBe('2002')
  })

  it('flags instructor roles', async () => {
    const { publicKey, sign } = await setup()
    const c = baseClaims('n2')
    c[ROLES] = ['http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor']
    const claims = await verifyLaunch(await sign(c), verifyOpts(publicKey))
    expect(claims.isInstructor).toBe(true)
  })

  it('rejects a replayed/unknown nonce', async () => {
    const { publicKey, sign } = await setup()
    const token = await sign(baseClaims('n3'))
    await expect(verifyLaunch(token, verifyOpts(publicKey, false))).rejects.toThrow(/nonce/)
  })

  it('rejects a wrong-deployment token', async () => {
    const { publicKey, sign } = await setup()
    const c = baseClaims('n4')
    c[D] = 'some-other-deployment'
    await expect(verifyLaunch(await sign(c), verifyOpts(publicKey))).rejects.toThrow(/deployment/)
  })

  it('rejects a wrong-audience token', async () => {
    const { publicKey, sign } = await setup()
    const token = await sign(baseClaims('n5'), { aud: 'someone-else' })
    await expect(verifyLaunch(token, verifyOpts(publicKey))).rejects.toThrow()
  })

  it('rejects an expired token', async () => {
    const { publicKey, sign } = await setup()
    const token = await sign(baseClaims('n6'), { exp: '-1m' })
    await expect(verifyLaunch(token, verifyOpts(publicKey))).rejects.toThrow()
  })

  it('rejects a token signed by a different key (tampered/forged)', async () => {
    const { publicKey } = await setup()
    const attacker = await setup()
    const forged = await attacker.sign(baseClaims('n7'))
    await expect(verifyLaunch(forged, verifyOpts(publicKey))).rejects.toThrow()
  })

  it('a different message version is rejected', async () => {
    const { publicKey, sign } = await setup()
    const c = baseClaims('n8')
    c[V] = '1.1.0'
    await expect(verifyLaunch(await sign(c), verifyOpts(publicKey))).rejects.toThrow(/1.3/)
  })
})
