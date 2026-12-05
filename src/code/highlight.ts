/**
 * Syntax colouring for the read-only code view, as flat token ranges so it
 * can be merged with per-character origins. Uses lowlight (already a
 * dependency, through the writing editor's code blocks) with only the three
 * course languages registered.
 *
 * Tokens are reduced to a few classes. The colouring is deliberately quiet
 * (weight and shade, almost no hue) because hue on this page means origin.
 */
import { common, createLowlight } from 'lowlight'

// `common` is lowlight's own grammar bundle (the writing editor already loads
// it), so highlight.js is not imported directly.
const lowlight = createLowlight({ python: common.python, javascript: common.javascript, typescript: common.typescript })

export type TokenClass = 'k' | 's' | 'c' | 'n' | 'f' | 'm'
export type Token = { from: number; to: number; cls: TokenClass }

const MAP: Record<string, TokenClass> = {
  keyword: 'k',
  built_in: 'k',
  literal: 'k',
  type: 'k',
  string: 's',
  regexp: 's',
  char: 's',
  comment: 'c',
  doctag: 'c',
  quote: 'c',
  number: 'n',
  title: 'f',
  meta: 'm',
}

type HNode = { type: string; value?: string; properties?: { className?: string[] }; children?: HNode[] }

function classOf(node: HNode): TokenClass | null {
  for (const c of node.properties?.className ?? []) {
    const key = c.replace(/^hljs-/, '').split('.')[0]
    if (MAP[key]) return MAP[key]
  }
  return null
}

/** Files above this size are shown without colouring. */
export const HIGHLIGHT_MAX_CHARS = 120_000

export function tokenize(text: string, language: string): Token[] {
  if (!text || text.length > HIGHLIGHT_MAX_CHARS || !lowlight.registered(language)) return []
  let tree: HNode
  try {
    tree = lowlight.highlight(language, text) as unknown as HNode
  } catch {
    return []
  }
  const out: Token[] = []
  let pos = 0
  const walk = (node: HNode, cls: TokenClass | null) => {
    if (node.type === 'text') {
      const len = node.value?.length ?? 0
      if (cls && len) {
        const last = out[out.length - 1]
        if (last && last.cls === cls && last.to === pos) last.to += len
        else out.push({ from: pos, to: pos + len, cls })
      }
      pos += len
      return
    }
    const own = node.type === 'element' ? classOf(node) ?? cls : cls
    for (const child of node.children ?? []) walk(child, own)
  }
  walk(tree, null)
  return out
}

export function languageOf(path: string, fallback: string): string {
  if (/\.py$/i.test(path)) return 'python'
  if (/\.(ts|tsx|mts|cts)$/i.test(path)) return 'typescript'
  if (/\.(js|jsx|mjs|cjs)$/i.test(path)) return 'javascript'
  if (/\.(txt|md|csv|json|in|out)$/i.test(path)) return 'plaintext'
  return fallback
}
