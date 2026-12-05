/**
 * Agentic-student harness — shared library.
 *
 * A recipe (procedural, LLM-authored, or adversarial) is replayed by a
 * deterministic driver into GENUINE ProseMirror transactions with naturalistic
 * human timing, then run through the REAL engine. Authorship is ground-truth by
 * construction because the driver places every character and tracks its origin.
 *
 * Design goals: NATURAL (real essay text, human cadence, planning pauses,
 * revisions, multi-paragraph, multi-sitting, ESL effort) and EXACT (the driver,
 * not a guess, owns the ground truth).
 */
import { getSchema } from '@tiptap/core'
import { EditorState, type Transaction } from '@tiptap/pm/state'
import type { Schema } from '@tiptap/pm/model'
import { extensions } from '../../../src/editor/extensions'
import { computeProvenance } from '../../../src/lib/provenance'
import { buildInstructorReport } from '../../../src/lib/instructorReport'
import { deriveVerdict, type Verdict } from '../../../src/lib/verdict'
import { computeTypeDetection } from '../../../src/lib/typeDetection'
import { derivePositiveSignals } from '../../../src/lib/positiveSignals'
import type { ServerEvent, Source } from '../../../src/lib/api'

export const schema = getSchema(extensions) as Schema

// ── seeded RNG (mulberry32) + helpers ────────────────────────────────────────
export function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const gauss = (r: () => number) => {
  const u = Math.max(1e-9, r()), v = r()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}
const between = (r: () => number, lo: number, hi: number) => lo + r() * (hi - lo)

// ── recipe schema (shared by all recipe sources) ─────────────────────────────
export type Origin = 'typed' | 'ai' | 'cited' | 'uncited'
export type Segment = {
  origin: Origin
  text: string
  /** typed-only: type `text`, then backspace `revise.find` chars and type `revise.replace` (a natural in-flight correction). */
  revise?: { find: string; replace: string }
  /** paste-only: after pasting, lightly edit (delete `trimChars` from the end, then type `addText`) — laundering-resistance probe. */
  editAfter?: { trimChars?: number; addText?: string }
}
export type Persona = {
  wpm: number // baseline typing speed (words/min)
  sigma: number // within-word lognormal IKI variance (0.4 calm … 0.95 erratic)
  planningRate: number // 0..1 propensity to pause at sentence/boundaries
  correctionRate: number // 0..1 per-char chance of an in-flight backspace+retype
  esl: boolean
  /** a naive automated script: perfectly fixed inter-key delay, no warmup,
   * fatigue, planning, or revision. (A *humanized* bot uses small sigma instead.) */
  mechanical?: boolean
  label?: string
}
export type Recipe = {
  id: string
  category: string // expected verdict band key (see VERDICT_FOR)
  esl?: boolean
  persona?: Partial<Persona>
  paragraphs: Segment[][]
  /** paragraph indices after which the writer leaves for hours (multi-sitting). */
  sittingBreaksAfter?: number[]
  /** count of in-app Ask-AI chat turns (for positive-signals; AI segments imply ≥1). */
  chatTurns?: number
  /** declared disclosure at submit (used AI / pasted external). */
  disclosure?: { usedAI?: boolean; pastedExternal?: boolean; selfOnly?: boolean }
  source?: 'procedural' | 'llm' | 'adversarial'
  /** overrides VERDICT_FOR[category] for the verdict-band check — used for LLM
   *  recipes where the ground-truth band is derived from the ACTUAL composition
   *  (the driver knows it exactly) rather than the agent's self-assigned label. */
  expectedBand?: Verdict[]
  note?: string
}

/** Ground-truth verdict band from a recipe's exact composition (same thresholds
 *  as deriveVerdict: uncited share + the 50-word floor). */
export function bandFromComposition(recipe: Recipe): Verdict[] {
  let typed = 0, ai = 0, cited = 0, uncited = 0
  for (const para of recipe.paragraphs) for (const seg of para) {
    const n = seg.text.length
    if (seg.origin === 'typed') typed += n + (seg.revise ? seg.revise.replace.length - seg.revise.find.length : 0)
    else if (seg.origin === 'ai') ai += n
    else if (seg.origin === 'cited') cited += n
    else uncited += n
  }
  const total = typed + ai + cited + uncited
  const words = Math.round(total / 5)
  if (words < 50) return ['insufficient']
  const u = total > 0 ? uncited / total : 0
  if (u >= 0.5) return ['copied']
  if (u >= 0.2) return ['likely_copied']
  if (u >= 0.08) return ['borderline']
  return ['fully_human']
}

const DEFAULT_PERSONA: Persona = { wpm: 38, sigma: 0.6, planningRate: 0.5, correctionRate: 0.05, esl: false }

// ── naturalistic typist ──────────────────────────────────────────────────────
function makeTypist(persona: Persona, r: () => number) {
  const baseIKI = 60_000 / (persona.wpm * 5)
  let charsTyped = 0
  let sessionMs = 0
  return {
    /** inter-key gap (ms) for the next char, given mid-word context. */
    keyGap(midWord: boolean): number {
      charsTyped += 1
      if (persona.mechanical) { sessionMs += baseIKI; return baseIKI } // fixed delay, no human dynamics
      // warmup: first ~40 chars slower, decaying 1.45→1.0
      const warmup = charsTyped < 40 ? 1.45 - (charsTyped / 40) * 0.45 : 1
      // mild fatigue: up to +14% after ~20 min of active time
      const fatigue = 1 + Math.min(0.14, sessionMs / 1_200_000 * 0.14)
      const micro = Math.exp(gauss(r) * persona.sigma)
      let g = Math.max(22, baseIKI * warmup * fatigue * micro)
      // ESL lexical-retrieval hesitations mid-word
      if (persona.esl && midWord && r() < 0.16) g += between(r, 250, 750)
      sessionMs += g
      return g
    },
    /** planning pause (ms) at a boundary; 0 if none this time. */
    planning(boundary: 'word' | 'sentence' | 'paragraph'): number {
      if (persona.mechanical) return 0
      const p = boundary === 'word' ? persona.planningRate * 0.08
        : boundary === 'sentence' ? persona.planningRate
        : Math.min(0.95, persona.planningRate * 1.4)
      if (r() >= p) return 0
      const ms = boundary === 'word' ? between(r, 350, 1100)
        : boundary === 'sentence' ? between(r, 800, 2600)
        : between(r, 1600, 5200)
      sessionMs += ms
      return ms
    },
    spend(ms: number) { sessionMs += ms },
  }
}

const isSentenceEnd = (ch: string) => ch === '.' || ch === '!' || ch === '?'

// ── the driver: recipe → real events + exact ground truth ────────────────────
export type BuiltSession = {
  events: ServerEvent[]
  sources: Source[]
  finalText: string
  truth: Record<Origin, number>
  chatTurns: number
}

export function buildSession(recipe: Recipe, seed: number): BuiltSession {
  const r = rng(seed)
  const persona: Persona = { ...DEFAULT_PERSONA, ...(recipe.esl ? { esl: true, sigma: 0.78, planningRate: 0.62, correctionRate: 0.09 } : {}), ...recipe.persona }
  const typist = makeTypist(persona, r)
  let state = EditorState.create({ schema })
  let now = 1000
  const events: ServerEvent[] = []
  const sources: Source[] = []
  const truth: Record<Origin, number> = { typed: 0, ai: 0, cited: 0, uncited: 0 }
  let chatTurns = recipe.chatTurns ?? 0

  const endPos = () => state.doc.content.size - 1
  const emit = (tr: Transaction, source: string, pastedTextLen?: number) => {
    const before = state.doc.nodeSize
    state = state.apply(tr)
    events.push({ ts: Math.round(now), source, delta: state.doc.nodeSize - before, steps: tr.steps.map((s) => s.toJSON()), pastedTextLen } as ServerEvent)
  }

  const typeChars = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      const midWord = ch !== ' ' && ch !== '\n' && i + 1 < text.length && text[i + 1] !== ' '
      now += typist.keyGap(midWord)
      if (ch === ' ') now += typist.planning('word')
      const tr = state.tr.insertText(ch, endPos())
      emit(tr, 'input')
      truth.typed += 1
      if (isSentenceEnd(ch)) now += typist.planning('sentence')
      // natural in-flight correction: backspace one char and retype it
      if (persona.correctionRate > 0 && ch !== ' ' && r() < persona.correctionRate) {
        now += typist.keyGap(true)
        emit(state.tr.delete(endPos() - 1, endPos()), 'input')
        truth.typed -= 1
        now += typist.keyGap(true)
        emit(state.tr.insertText(ch, endPos()), 'input')
        truth.typed += 1
      }
    }
  }

  const pasteText = (text: string, origin: 'cited' | 'uncited') => {
    now += between(r, 600, 1800) // tab-switch / locate-source gap
    emit(state.tr.insertText(text, endPos()), 'paste', text.length)
    if (origin === 'cited') sources.push({ pasteTs: Math.round(now), sourceType: 'paper', usage: 'quoted' } as unknown as Source)
    truth[origin] += text.length
  }

  const aiInsert = (text: string) => {
    chatTurns += 1
    now += between(r, 1500, 4000) // compose prompt, read suggestion, click insert
    emit(state.tr.insertText(text, endPos()), 'ai', text.length)
    truth.ai += text.length
  }

  const editAfterPaste = (e: NonNullable<Segment['editAfter']>, origin: 'cited' | 'uncited', pasteLen: number) => {
    if (e.trimChars && e.trimChars > 0) {
      const k = Math.min(e.trimChars, pasteLen, Math.max(0, state.doc.content.size - 2))
      now += typist.keyGap(false)
      emit(state.tr.delete(endPos() - k, endPos()), 'input')
      truth[origin] -= k // the trimmed tail is the pasted text we just inserted — keep ground truth exact
    }
    if (e.addText) typeChars(e.addText)
  }

  const playSegment = (seg: Segment) => {
    if (seg.origin === 'typed') {
      if (seg.revise) {
        typeChars(seg.text)
        // backspace the "wrong" tail, retype the correction
        const k = Math.min(seg.revise.find.length, seg.text.length)
        for (let j = 0; j < k; j++) { now += typist.keyGap(true); emit(state.tr.delete(endPos() - 1, endPos()), 'input'); truth.typed -= 1 }
        now += typist.planning('word')
        typeChars(seg.revise.replace)
      } else {
        typeChars(seg.text)
      }
    } else if (seg.origin === 'ai') {
      aiInsert(seg.text)
    } else {
      pasteText(seg.text, seg.origin)
      if (seg.editAfter) editAfterPaste(seg.editAfter, seg.origin, seg.text.length)
    }
  }

  recipe.paragraphs.forEach((para, pi) => {
    para.forEach(playSegment)
    const isLast = pi === recipe.paragraphs.length - 1
    if (!isLast) {
      now += typist.planning('paragraph')
      emit(state.tr.split(endPos()), 'input') // Enter → new paragraph
      if (recipe.sittingBreaksAfter?.includes(pi)) {
        const breakMs = between(r, 6 * 3600_000, 28 * 3600_000) // 6–28h away
        now += breakMs
        typist.spend(0) // sitting gap is idle, not active time
      }
    }
  })

  const finalText = state.doc.textBetween(0, state.doc.content.size, ' ')
  return { events, sources, finalText, truth, chatTurns }
}

// ── evaluation vs ground truth ───────────────────────────────────────────────
export const VERDICT_FOR: Record<string, Verdict[]> = {
  fully_human: ['fully_human'], sanctioned_ai: ['fully_human'], borderline: ['borderline'],
  likely_copied: ['likely_copied', 'copied'], copied: ['copied', 'likely_copied'],
  esl_human: ['fully_human'], copytyping: ['fully_human', 'borderline'], scripted: ['fully_human', 'borderline'],
  // adversarial expectations are carried on the recipe itself via category
  launder_paste_edit: ['likely_copied', 'copied'], launder_ai_retype: ['fully_human'],
  mixed: ['borderline', 'likely_copied'], short_human: ['fully_human', 'insufficient'],
}
// categories whose RECIPE is genuine human composition — a type-flag here is a
// false positive. (launder_ai_retype is excluded: hand-copying external AI text
// IS transcription, so a copy-typing flag there is a desirable true signal.)
const HUMAN_LIKE = new Set(['fully_human', 'sanctioned_ai', 'borderline', 'likely_copied', 'copied', 'esl_human', 'mixed', 'short_human'])
const ENGINE_KEYS: Origin[] = ['typed', 'ai', 'cited', 'uncited']
// engine category keys ↔ our origin keys
const CAT_KEY: Record<Origin, string> = { typed: 'typed', ai: 'internal_ai', cited: 'external_attributed', uncited: 'external_unattributed' }

export type EvalRow = {
  id: string; category: string; esl: boolean; source: string; seed: number; words: number; verdict: Verdict
  verdictOK: boolean; provErrPct: number; tv: number
  flaggedCopy: boolean; flaggedScript: boolean; typeFP: boolean
  /** The advisory was assessed, not withheld by an abstention rule (too short, too little typing, chunked input). */
  assessedCopy: boolean; assessedScript: boolean
  positiveBadges: number
  truth: Record<Origin, number>; engineShares: Record<Origin, number>
  note?: string
}

export function evalRecipe(recipe: Recipe, seed: number): EvalRow {
  const built = buildSession(recipe, seed)
  const prov = computeProvenance(schema, [], built.events)
  const report = buildInstructorReport(prov, built.sources)
  const td = computeTypeDetection(built.events, { totalWords: report.totalWords })
  const v = deriveVerdict(report, td)
  const positive = derivePositiveSignals(report, { chatTurns: built.chatTurns, sourcesCount: built.sources.length, disclosure: recipe.disclosure })

  const totalTruth = ENGINE_KEYS.reduce((s, k) => s + built.truth[k], 0)
  const shareEngine = (o: Origin) => (report.categories.find((c) => c.key === CAT_KEY[o])?.pct ?? 0)
  const shareTruth = (o: Origin) => (totalTruth > 0 ? built.truth[o] / totalTruth : 0)
  const engineShares = Object.fromEntries(ENGINE_KEYS.map((o) => [o, shareEngine(o)])) as Record<Origin, number>
  const provErr = ENGINE_KEYS.reduce((m, o) => Math.max(m, Math.abs(shareEngine(o) - shareTruth(o))), 0)
  const tv = 0.5 * ENGINE_KEYS.reduce((s, o) => s + Math.abs(shareEngine(o) - shareTruth(o)), 0)

  const bands = recipe.expectedBand ?? VERDICT_FOR[recipe.category] ?? []
  const verdictOK = bands.includes(v.verdict)
  const flaggedCopy = td.copyTyping.fired, flaggedScript = td.scripted.fired
  const typeFP = HUMAN_LIKE.has(recipe.category) && (flaggedCopy || flaggedScript)

  return {
    id: recipe.id, category: recipe.category, esl: !!recipe.esl, source: recipe.source ?? 'procedural', seed,
    words: report.totalWords, verdict: v.verdict, verdictOK, provErrPct: Math.round(provErr * 100), tv: Math.round(tv * 1000) / 1000,
    flaggedCopy, flaggedScript, typeFP, positiveBadges: positive.badges.length,
    assessedCopy: !td.copyTyping.suppressedReason, assessedScript: !td.scripted.suppressedReason,
    truth: built.truth, engineShares, note: recipe.note,
  }
}
