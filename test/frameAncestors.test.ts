import { describe, expect, it } from 'vitest'
import { frameAncestors } from '../server/lib/frameAncestors'

describe('frame-ancestors for LMS embedding', () => {
  it('keeps the Canvas default when nothing is configured', () => {
    expect(frameAncestors({})).toBe("frame-ancestors 'self' https://*.instructure.com")
    expect(frameAncestors({ CANVAS_BASE_URL: 'https://asu.instructure.com/' })).toBe(
      "frame-ancestors 'self' https://asu.instructure.com https://*.instructure.com",
    )
  })

  it('allows exactly the listed LMS origins once an admin lists them', () => {
    expect(frameAncestors({ LTI_FRAME_ANCESTORS: 'https://moodle.example.edu  https://*.brightspace.com' })).toBe(
      "frame-ancestors 'self' https://moodle.example.edu https://*.brightspace.com",
    )
  })

  it('drops anything that is not an https origin, so a typo cannot widen framing', () => {
    const bad: string[] = []
    const csp = frameAncestors({ LTI_FRAME_ANCESTORS: "* http://lms.example.edu https://ok.example.edu https://x.edu/path 'unsafe-inline'" }, (v) => bad.push(v))
    expect(csp).toBe("frame-ancestors 'self' https://ok.example.edu")
    expect(bad).toEqual(['*', 'http://lms.example.edu', 'https://x.edu/path', "'unsafe-inline'"])
  })

  it('admits a plain-http origin on this machine outside production only (a local LMS stand-in)', () => {
    const local = 'http://127.0.0.1:3208 http://localhost:5173 http://[::1]:8080 http://localhost.evil.example'
    const bad: string[] = []
    expect(frameAncestors({ LTI_FRAME_ANCESTORS: local, NODE_ENV: 'development' }, (v) => bad.push(v))).toBe(
      "frame-ancestors 'self' http://127.0.0.1:3208 http://localhost:5173 http://[::1]:8080",
    )
    expect(bad).toEqual(['http://localhost.evil.example'])
    const prodBad: string[] = []
    expect(frameAncestors({ LTI_FRAME_ANCESTORS: local, NODE_ENV: 'production' }, (v) => prodBad.push(v))).toBe("frame-ancestors 'self'")
    expect(prodBad).toHaveLength(4)
  })
})
