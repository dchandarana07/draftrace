/**
 * Product-view text measures for a submission: Flesch Reading Ease, mean word
 * length and mean sentence length. These describe how the final text is
 * formulated (who wrote it), alongside the process measures that describe how
 * it was entered. They are context for the instructor, never a verdict.
 *
 * Flesch (1948): 206.835 − 1.015·(words/sentences) − 84.6·(syllables/words).
 * Syllables are counted with a standard vowel-group heuristic; it is
 * approximate (English only), which is fine for comparing groups of responses.
 */
import { countWords, splitSentences } from './categories'

export type Readability = {
  words: number
  sentences: number
  /** Flesch Reading Ease, higher = easier. Null when there is too little text. */
  fleschReadingEase: number | null
  /** Mean letters/digits per word. */
  meanWordLength: number | null
  /** Mean characters per sentence (including spaces and punctuation). */
  meanSentenceLength: number | null
}

/** Below this the measures are too noisy to show. */
export const MIN_READABILITY_WORDS = 20

const WORD_RE = /[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu

export function countSyllables(word: string): number {
  const w = word.toLowerCase().replace(/[^a-z]/g, '')
  if (!w) return 0
  if (w.length <= 3) return 1
  const trimmed = w
    .replace(/(?:[^laeiouy]es|[^laeiouy]ed|[^laeiouy]e)$/, '')
    .replace(/^y/, '')
  const groups = trimmed.match(/[aeiouy]{1,2}/g)
  // A vowel right before "-ing" is its own syllable (be-ing, do-ing, go-ing).
  const hiatus = /[aeiouy]ing$/.test(w) ? 1 : 0
  return Math.max(1, (groups ? groups.length : 0) + hiatus)
}

const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d

/** Accepts the text as blocks (paragraphs, list items): a block always ends a
 *  sentence, so a bullet or an unpunctuated last line never runs into the next. */
export function computeReadability(input: string | string[]): Readability {
  const blocks = (Array.isArray(input) ? input : input.split(/\n+/))
    .map((b) => b.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  const clean = blocks.join(' ')
  const tokens = clean.match(WORD_RE) ?? []
  const words = countWords(clean)
  const sentences = blocks.flatMap((b) => splitSentences(b))
  const n = tokens.length
  const s = sentences.length
  if (n < MIN_READABILITY_WORDS || s === 0) {
    return { words, sentences: s, fleschReadingEase: null, meanWordLength: null, meanSentenceLength: null }
  }
  const letters = tokens.reduce((acc, t) => acc + t.replace(/['’]/g, '').length, 0)
  const syllables = tokens.reduce((acc, t) => acc + countSyllables(t), 0)
  const sentenceChars = sentences.reduce((acc, x) => acc + x.length, 0)
  return {
    words,
    sentences: s,
    fleschReadingEase: round(206.835 - 1.015 * (n / s) - 84.6 * (syllables / n), 1),
    meanWordLength: round(letters / n, 2),
    meanSentenceLength: round(sentenceChars / s, 1),
  }
}
