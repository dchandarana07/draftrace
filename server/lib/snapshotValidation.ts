import { getSchema } from '@tiptap/core'
import { extensions } from '../../src/editor/extensions'

const pmSchema = getSchema(extensions)

/** Validate before persistence, including on the zero-event replay path. */
export function parseSnapshot(ts: unknown, content: unknown): { ts: number; content: object } {
  if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < 0) throw new Error('invalid timestamp')
  return { ts, content: parseDocument(content) }
}

/** Shared document validation for snapshots and submitted content. */
export function parseDocument(content: unknown): object {
  if (!content || typeof content !== 'object' || Array.isArray(content) || (content as { type?: unknown }).type !== 'doc') {
    throw new Error('document required')
  }
  // Bound nesting before calling ProseMirror's recursive parser. PostgreSQL
  // jsonb also cannot store NULs, including those in attributes and marks.
  const pending: Array<{ value: unknown; depth: number }> = [{ value: content, depth: 0 }]
  let visited = 0
  while (pending.length) {
    const { value, depth } = pending.pop()!
    if (++visited > 100_000 || depth > 100) throw new Error('document too complex')
    if (typeof value === 'string' && value.includes('\u0000')) throw new Error('NUL in document')
    if (value && typeof value === 'object') {
      const item = value as { type?: unknown; attrs?: unknown }
      // Tiptap v2's schema has no attribute validators for these types.
      // node.check() accepts href objects; the link renderer then calls
      // uri.replace and throws. Keep the existing string/null URL behavior,
      // including relative links and embedded images, but reject other shapes.
      if ((item.type === 'link' || item.type === 'image') && item.attrs != null) {
        if (typeof item.attrs !== 'object' || Array.isArray(item.attrs)) throw new Error('invalid attribute object')
        const attrs = item.attrs as Record<string, unknown>
        const fields = item.type === 'link' ? ['href', 'target', 'rel', 'class'] : ['src', 'alt', 'title']
        for (const field of fields) {
          if (attrs[field] != null && typeof attrs[field] !== 'string') throw new Error(`invalid ${item.type} ${field}`)
        }
      }
      for (const [key, child] of Object.entries(value)) {
        if (key.includes('\u0000')) throw new Error('NUL in key')
        pending.push({ value: child, depth: depth + 1 })
      }
    }
  }
  const doc = pmSchema.nodeFromJSON(content)
  doc.check()
  return doc.toJSON() as object
}
