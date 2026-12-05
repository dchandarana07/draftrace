import { useEffect, useRef, useState } from 'react'

const reducedMotion = () =>
  typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

/**
 * Animates a number from 0 to `value` once on mount (ease-out cubic), then
 * tracks later value changes instantly — the reveal is a one-time entrance,
 * not a perpetual distraction. Honors prefers-reduced-motion.
 */
export function useCountUp(value: number, durationMs = 700): number {
  const [display, setDisplay] = useState(reducedMotion() ? value : 0)
  const animated = useRef(false)

  useEffect(() => {
    if (animated.current || reducedMotion() || value === 0) {
      animated.current = true
      setDisplay(value)
      return
    }
    animated.current = true
    let raf = 0
    const start = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs)
      const eased = 1 - Math.pow(1 - t, 3)
      setDisplay(Math.round(value * eased))
      if (t < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [value, durationMs])

  return display
}

/**
 * 0→1 reveal progress for one-time chart entrances (donut sweep, band grow).
 */
export function useRevealProgress(durationMs = 700): number {
  const [p, setP] = useState(reducedMotion() ? 1 : 0)
  useEffect(() => {
    if (reducedMotion()) return
    let raf = 0
    const start = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs)
      setP(1 - Math.pow(1 - t, 3))
      if (t < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [durationMs])
  return p
}
