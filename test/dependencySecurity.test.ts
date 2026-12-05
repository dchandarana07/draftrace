import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { mergeAttributes } from '@tiptap/core'
import { DOMSerializer } from '@tiptap/pm/model'

const require = createRequire(import.meta.url)

// GHSA-cp6q-959q-f8rh: the published v2 backport must protect both exports.
// Do not replace this with a version assertion: advisory ranges can lag backports.
describe.each([
  ['ESM', mergeAttributes],
  ['CommonJS', require('@tiptap/core').mergeAttributes as typeof mergeAttributes],
] as const)('Tiptap %s attribute security', (_format, merge) => {
  it('does not promote JSON __proto__ values into executable DOM attributes', () => {
    const untrusted = JSON.parse('{"__proto__":{"src":"invalid:","onerror":"globalThis.compromised=true"}}')
    const attrs = merge({ alt: 'student image' }, untrusted)
    expect(Object.getPrototypeOf(attrs)).toBe(Object.prototype)
    expect(attrs.onerror).toBeUndefined()
    expect(attrs.src).toBeUndefined()

    // Exercise ProseMirror's real attribute enumeration without adding a DOM
    // dependency. This sink records every setAttribute call, including inherited
    // keys; the vulnerable helper would deliver onerror and src here.
    const written = new Map<string, string>()
    const element = { setAttribute: (key: string, value: string) => written.set(key, String(value)) }
    const document = { createElement: () => element } as unknown as Document
    DOMSerializer.renderSpec(document, ['img', attrs])
    expect(written.get('alt')).toBe('student image')
    expect(written.has('onerror')).toBe(false)
    expect(written.has('src')).toBe(false)
  })
})
