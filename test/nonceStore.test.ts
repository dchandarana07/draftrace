import { describe, expect, it } from 'vitest'
import { NonceStore } from '../server/lib/nonceStore'

describe('LTI nonce store', () => {
  it('accepts a nonce once and again only after it expires', () => {
    const store = new NonceStore(1000)
    expect(store.claim('n', 0)).toBe('fresh')
    expect(store.claim('n', 999)).toBe('replayed')
    expect(store.claim('n', 1000)).toBe('fresh')
  })
  it('drops expired nonces so it does not grow with traffic', () => {
    const store = new NonceStore(1000, 50_000, 500)
    for (let i = 0; i < 100; i++) store.claim(`a${i}`, 0)
    expect(store.size).toBe(100)
    store.claim('later', 2000)
    expect(store.size).toBe(1)
  })
  it('never exceeds its bound, and refuses rather than evict a live nonce', () => {
    const store = new NonceStore(1000, 3)
    for (const n of ['a', 'b', 'c']) expect(store.claim(n, 0)).toBe('fresh')
    expect(store.claim('d', 1)).toBe('full')
    expect(store.size).toBe(3)
    expect(store.claim('a', 2)).toBe('replayed') // still protected
    expect(store.claim('d', 1000)).toBe('fresh') // room again once the others expire
    expect(store.size).toBe(1)
  })
})
