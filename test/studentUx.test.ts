import { describe, expect, it } from 'vitest'
import { describeAuthError, downloadName, isInvalidLinkError, timerAnnouncement, withoutStatus } from '../src/lib/studentUx'

describe('isInvalidLinkError', () => {
  it('treats only a server 404/410 as a bad link', () => {
    expect(isInvalidLinkError(new Error('404 not found'))).toBe(true)
    expect(isInvalidLinkError(new Error('410 gone'))).toBe(true)
  })
  it('treats timeouts, offline, rate limits and server errors as transient', () => {
    for (const message of ['Recovery timed out. Retry when connected.', 'Failed to fetch', '500 boom', '502 Bad Gateway', '429 slow down', '4040 odd'])
      expect(isInvalidLinkError(new Error(message))).toBe(false)
    expect(isInvalidLinkError(undefined)).toBe(false)
  })
})

describe('timerAnnouncement', () => {
  it('speaks once when the timer appears, then only at milestones', () => {
    expect(timerAnnouncement(null, 19.6 * 60_000)).toBe('20 minutes remaining')
    expect(timerAnnouncement(19.6 * 60_000, 19.5 * 60_000)).toBeNull()
    expect(timerAnnouncement(5 * 60_000 + 400, 5 * 60_000 - 100)).toBe('5 minutes remaining')
    expect(timerAnnouncement(60_400, 59_900)).toBe('1 minute remaining')
  })
  it('does not speak every second in the last minute', () => {
    const spoken: string[] = []
    let prev: number | null = 60_500
    for (let now = 60_000; now >= 0; now -= 500) {
      const message = timerAnnouncement(prev, now)
      if (message) spoken.push(message)
      prev = now
    }
    expect(spoken).toEqual(['1 minute remaining', '30 seconds remaining', '10 seconds remaining', 'Time is up.'])
  })
  it('announces only the nearest milestone after a throttled jump', () => {
    expect(timerAnnouncement(6 * 60_000, 25_000)).toBe('30 seconds remaining')
  })
})

describe('student-facing error text', () => {
  it('never shows a raw status code for sign-in failures', () => {
    for (const raw of ['500 Internal Server Error', 'Failed to fetch', '401 unauthorized', '429 too many'])
      expect(describeAuthError(raw)).not.toMatch(/\d{3}/)
    expect(describeAuthError('500 x', false)).toMatch(/internet connection/)
    expect(describeAuthError('403 forbidden')).toMatch(/course page/)
  })
  it('strips the status prefix', () => {
    expect(withoutStatus('423 This assignment is closed.')).toBe('This assignment is closed.')
    expect(withoutStatus('No code here')).toBe('No code here')
  })
  it('builds a safe download name', () => {
    expect(downloadName('My Essay: Draft #2 / final', 'copy', 'txt')).toBe('My-Essay-Draft-2-final-copy.txt')
    expect(downloadName('', 'copy', 'txt')).toBe('document-copy.txt')
    expect(downloadName(undefined, 'copy', 'txt')).toBe('document-copy.txt')
  })
})
