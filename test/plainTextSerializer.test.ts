import { describe, it, expect } from 'vitest'
import { getSchema, getText, getTextSerializersFromSchema } from '@tiptap/core'
import type { Schema } from '@tiptap/pm/model'
import { extensions } from '../src/editor/extensions'

// The 2026-08-30 trial's two "replay mismatches": the replayed docs were
// byte-identical to the submitted docs, but the server serialized hardBreak
// as nothing (textBetween) while the client's editor.getText() renders it as
// '\n'. Any multi-line paste therefore "mismatched". The server must
// serialize exactly like the client (server/lib/exportDoc.ts docPlainText —
// duplicated here because importing exportDoc pulls in the DB client).
const schema = getSchema(extensions) as Schema
const textSerializers = getTextSerializersFromSchema(schema)
const docPlainText = (node: import('@tiptap/pm/model').Node) =>
  getText(node, { blockSeparator: '\n', textSerializers })

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

describe('server plain-text serialization matches the client', () => {
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Team | Goals | Coach' },
          { type: 'hardBreak' },
          { type: 'text', text: 'A | 12 | X' },
          { type: 'hardBreak' },
          { type: 'text', text: 'B | 18 | Y' },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'After the table.' }] },
    ],
  })

  it('hardBreak becomes a newline, exactly as editor.getText() renders it', () => {
    const text = docPlainText(doc)
    expect(text).toContain('Coach\nA | 12')
    expect(text).toContain('X\nB | 18')
  })

  it('whitespace-normalized comparison with a client getText agrees (the replay-mismatch check)', () => {
    // client default: blockSeparator '\n\n', hardBreak renderText '\n'
    const clientText = getText(doc, { blockSeparator: '\n\n', textSerializers })
    expect(norm(docPlainText(doc))).toBe(norm(clientText))
  })

  it('the old textBetween serialization is what used to disagree', () => {
    const old = doc.textBetween(0, doc.content.size, '\n')
    expect(norm(old)).not.toBe(norm(docPlainText(doc))) // documents the bug this guards against
  })
})
