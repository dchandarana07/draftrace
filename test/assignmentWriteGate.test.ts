/**
 * The availability gate that every write to an assignment-bound session passes
 * through (events, snapshots, sources, submit, session create). These tests
 * exist because the original code enforced the window only at session
 * creation — events were accepted before unlock and forever after lock, and
 * the generic POST /api/sessions bypassed the check entirely.
 */
import { describe, it, expect } from 'vitest'
import { assignmentWriteBlock } from '../server/lib/assignmentGate'

const min = 60_000
const open = { published: 'true', unlockAt: null, lockAt: null }

describe('assignmentWriteBlock', () => {
  it('allows writes to an open assignment', () => {
    expect(assignmentWriteBlock(open)).toBeNull()
    expect(
      assignmentWriteBlock({
        published: 'true',
        unlockAt: new Date(Date.now() - 5 * min),
        lockAt: new Date(Date.now() + 5 * min),
      }),
    ).toBeNull()
  })

  it('blocks writes before unlock — strictly, no grace', () => {
    const block = assignmentWriteBlock({
      published: 'true',
      unlockAt: new Date(Date.now() + 5 * min),
      lockAt: null,
    })
    expect(block?.status).toBe(403)
    expect(block?.body.code).toBe('assignment_locked')
  })

  it('blocks writes to an unpublished assignment — strictly', () => {
    const block = assignmentWriteBlock({ ...open, published: 'false' })
    expect(block?.status).toBe(403)
    expect(block?.body.code).toBe('unpublished')
  })

  it('grace mode allows trailing flushes inside the post-lock window', () => {
    // 2 minutes after lock: the client's buffered events are still arriving.
    const closed2min = {
      published: 'true',
      unlockAt: null,
      lockAt: new Date(Date.now() - 2 * min),
    }
    expect(assignmentWriteBlock(closed2min, 'grace')).toBeNull()
  })

  it('strict mode (the default) rejects a just-closed assignment — no grace', () => {
    // The grace must never apply to session creation, chat, sources, or
    // patches: a reviewer proved grace-on-create reopened the whole window
    // (mint a fresh session post-lock, write for ten minutes, submit).
    const closed2min = {
      published: 'true',
      unlockAt: null,
      lockAt: new Date(Date.now() - 2 * min),
    }
    expect(assignmentWriteBlock(closed2min)?.body.code).toBe('assignment_closed')
    expect(assignmentWriteBlock(closed2min, 'strict')?.body.code).toBe('assignment_closed')
  })

  it('grace mode still blocks writes once the grace window has passed', () => {
    const block = assignmentWriteBlock(
      {
        published: 'true',
        unlockAt: null,
        lockAt: new Date(Date.now() - 16 * min), // LATE_WRITE_GRACE_MS is 15 min (≥ the deadline ingest grace)
      },
      'grace',
    )
    expect(block?.status).toBe(403)
    expect(block?.body.code).toBe('assignment_closed')
  })

  it('grace mode survives instructor config changes under live writers', () => {
    // A session can only exist if creation passed the STRICT gate while open,
    // so locked_until/unpublished mid-session means the instructor changed
    // config underneath the class. The recorder treats 403 as terminal and
    // wipes its durable queue — grace-mode writes must keep flowing.
    expect(
      assignmentWriteBlock(
        { published: 'true', unlockAt: new Date(Date.now() + 5 * min), lockAt: null },
        'grace',
      ),
    ).toBeNull()
    expect(
      assignmentWriteBlock({ published: 'false', unlockAt: null, lockAt: null }, 'grace'),
    ).toBeNull()
    // ...while strict paths (create/chat/sources) still stop.
    expect(
      assignmentWriteBlock({ published: 'false', unlockAt: null, lockAt: null }, 'strict')?.body
        .code,
    ).toBe('unpublished')
  })

  it('unpublished wins over any window state (strict)', () => {
    const block = assignmentWriteBlock({
      published: 'false',
      unlockAt: new Date(Date.now() + 5 * min),
      lockAt: new Date(Date.now() - 2 * min),
    })
    // windowState checks published first — a pulled assignment accepts no NEW work.
    expect(block?.body.code).toBe('unpublished')
  })
})
