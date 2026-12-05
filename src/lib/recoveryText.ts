/**
 * Readable text from a preserved local copy.
 *
 * The browser keeps recovery copies as the editor's document JSON
 * (ProseMirror/TipTap). That file is lossless and is what an instructor or
 * support needs to restore a document — but to a student it is unreadable
 * markup. This turns the same JSON into plain text they can open anywhere.
 *
 * Deliberately schema-free: a recovery copy may be from an older build, be
 * partly malformed, or hold node types this build does not know. Unknown
 * nodes contribute their text; nothing here throws.
 */

type PMNode = {
  type?: unknown
  text?: unknown
  attrs?: Record<string, unknown> | null
  content?: unknown
}

const children = (n: PMNode): PMNode[] =>
  Array.isArray(n.content) ? (n.content.filter((c) => c && typeof c === 'object') as PMNode[]) : []

/** Inline text of a node (text, hard breaks, inline images). */
function inline(n: PMNode): string {
  if (n.type === 'text') return typeof n.text === 'string' ? n.text : ''
  if (n.type === 'hardBreak') return '\n'
  if (n.type === 'image') return imageText(n)
  return children(n).map(inline).join('')
}

function imageText(n: PMNode): string {
  const alt = typeof n.attrs?.alt === 'string' && n.attrs.alt.trim() ? `: ${n.attrs.alt.trim()}` : ''
  return `[image${alt}]`
}

const indent = (text: string, prefix: string, rest = ' '.repeat(prefix.length)) =>
  text.split('\n').map((line, i) => (i === 0 ? prefix : line ? rest : '') + line).join('\n')

/** Block-level text: one string per block, joined by blank lines by the caller. */
function blocks(n: PMNode): string[] {
  switch (n.type) {
    case 'doc':
      return children(n).flatMap(blocks)
    case 'paragraph':
    case 'heading':
      return [inline(n)]
    case 'codeBlock':
      return [inline(n)]
    case 'horizontalRule':
      return ['———']
    case 'image':
      return [imageText(n)]
    case 'blockquote':
      return [children(n).flatMap(blocks).join('\n\n').split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n')]
    case 'bulletList':
    case 'orderedList':
    case 'taskList': {
      const start = typeof n.attrs?.start === 'number' ? n.attrs.start : 1
      const items = children(n).map((item, i) => {
        const marker = n.type === 'orderedList'
          ? `${start + i}. `
          : n.type === 'taskList'
            ? (item.attrs?.checked ? '[x] ' : '[ ] ')
            : '- '
        return indent(children(item).flatMap(blocks).join('\n'), marker)
      })
      return [items.join('\n')]
    }
    case 'table':
      return [children(n).map((row) => children(row).map((cell) => children(cell).flatMap(blocks).join(' ').replace(/\s*\n\s*/g, ' ')).join(' | ')).join('\n')]
    default: {
      // Unknown block (or a stray inline node at block level): keep its text.
      const kids = children(n)
      if (n.type === 'text' || kids.every((k) => k.type === 'text' || k.type === 'hardBreak')) {
        const t = inline(n)
        return t ? [t] : []
      }
      return kids.flatMap(blocks)
    }
  }
}

/**
 * Plain text for a recovery copy, or null when there is nothing readable in
 * it (the caller then offers only the raw file). Text that is not JSON at all
 * is returned as is: it already is readable.
 */
export function recoveryText(raw: string | null | undefined): string | null {
  if (raw == null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw.trim() ? raw : null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const text = blocks(parsed as PMNode).join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
  return text ? `${text}\n` : null
}
