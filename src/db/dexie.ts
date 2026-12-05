import Dexie, { type Table } from 'dexie'
import type { JSONContent } from '@tiptap/react'

export type DocRecord = {
  id: string
  /** Server-side session id; set once the doc is registered with the backend. */
  sessionId: string | null
  /** Canvas/LTI assignment this doc belongs to (set when launched from Canvas). */
  assignmentId?: string | null
  title: string
  content: JSONContent
  createdAt: number
  updatedAt: number
}

/**
 * Phase 2 readiness: every transaction the editor emits gets pushed into this
 * table as a compact event. Nothing in the UI consumes it yet — it's here so
 * the replay/keystroke pipeline can be wired later without schema changes.
 */
export type KeystrokeEvent = {
  id?: number
  docId: string
  ts: number
  source: 'input' | 'paste' | 'drop' | 'history' | 'format' | 'unknown'
  /** Serialized ProseMirror steps — opaque on purpose */
  steps: unknown[]
  /** Char count delta so downstream can cheaply bucket paste-bursts */
  delta: number
}

/**
 * An event the recorder has emitted but the server has NOT yet acknowledged.
 * Survives reloads and crashes: on the next visit to the same session the
 * queue drains again, and the server's (session_id, client_seq) unique index
 * makes any double-send harmless. This is the "persistent browser storage"
 * fallback the team asked for — the in-class pilot cannot lose a student's
 * final minute to a closed lid.
 */
export type PendingEvent = {
  id?: number
  sessionId: string
  ev: {
    ts: number
    source: string
    delta: number
    steps: unknown[]
    pastedTextLen?: number
    clientSeq: number
  }
}

class AsuWriterDB extends Dexie {
  docs!: Table<DocRecord, string>
  events!: Table<KeystrokeEvent, number>
  pending!: Table<PendingEvent, number>

  constructor() {
    super('asu-writer')
    this.version(1).stores({
      docs: 'id, updatedAt',
      events: '++id, docId, ts',
    })
    // v2 adds the sessionId column on docs (back-fills are null until first save).
    this.version(2)
      .stores({
        docs: 'id, sessionId, updatedAt',
        events: '++id, docId, ts',
      })
      .upgrade(async (tx) => {
        await tx
          .table<DocRecord>('docs')
          .toCollection()
          .modify((d) => {
            if (d.sessionId === undefined) d.sessionId = null
          })
      })
    // v3 indexes assignmentId so an LTI-launched doc can be found by assignment.
    this.version(3).stores({
      docs: 'id, sessionId, assignmentId, updatedAt',
      events: '++id, docId, ts',
    })
    // v4 adds the unacknowledged-event queue (see PendingEvent above).
    this.version(4).stores({
      docs: 'id, sessionId, assignmentId, updatedAt',
      events: '++id, docId, ts',
      pending: '++id, sessionId',
    })
  }
}

export const db = new AsuWriterDB()
