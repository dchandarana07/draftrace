/**
 * The one word count students see.
 *
 * The writing page used to show two different counts stacked on top of each
 * other: the status bar used TipTap's CharacterCount (splits on the space
 * character only, so a tab, a non-breaking space or a line inside a code
 * block glued words together) and the strip under it split the editor's
 * plain text on any whitespace. The instructor report counts words with
 * `countWords` (src/lib/categories.ts: any run of whitespace separates
 * words), so that is the definition here too — what a student sees is what
 * their instructor sees.
 */
import type { Node as PMNode } from '@tiptap/pm/model'
import { countWords } from '../lib/categories'

const READING_WPM = 220

export type DocStats = {
  /** Words, split on any whitespace; blocks and line breaks separate words. */
  words: number
  /** Characters of text, spaces included, paragraph breaks not counted.
   *  Counted by code point, so an emoji is one character. */
  characters: number
  /** Minutes to read at ~220 words a minute (at least 1 once there is text). */
  readMinutes: number
}

export function docStats(doc: Pick<PMNode, 'textBetween' | 'content'>): DocStats {
  const size = doc.content.size
  const words = countWords(doc.textBetween(0, size, '\n', '\n'))
  let characters = 0
  for (const _ of doc.textBetween(0, size, '', '')) characters++
  return { words, characters, readMinutes: words === 0 ? 0 : Math.max(1, Math.round(words / READING_WPM)) }
}

/** Words in a block (or any node) by the same rule. */
export function nodeWords(node: Pick<PMNode, 'textBetween' | 'content'>): number {
  return countWords(node.textBetween(0, node.content.size, '\n', '\n'))
}
