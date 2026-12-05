import StarterKit from '@tiptap/starter-kit'
import { mergeAttributes } from '@tiptap/core'
import type { DOMOutputSpec } from '@tiptap/pm/model'
import Underline from '@tiptap/extension-underline'
import Link from '@tiptap/extension-link'
import TextAlign from '@tiptap/extension-text-align'
import Table from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableHeader from '@tiptap/extension-table-header'
import TableCell from '@tiptap/extension-table-cell'
import Image from '@tiptap/extension-image'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import CharacterCount from '@tiptap/extension-character-count'
import Placeholder from '@tiptap/extension-placeholder'
import Typography from '@tiptap/extension-typography'
import Highlight from '@tiptap/extension-highlight'
import Subscript from '@tiptap/extension-subscript'
import Superscript from '@tiptap/extension-superscript'
import TextStyle from '@tiptap/extension-text-style'
import { Color } from '@tiptap/extension-color'
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight'
import { common, createLowlight } from 'lowlight'

// Highlighting is decoration only (it never changes the document or the
// replay). The writing editor registers the languages a class is likely to
// paste, not lowlight's whole common set, which was most of the student
// bundle's highlighting weight. A block in another language is still kept
// and shown, auto-detected among these.
const lowlight = createLowlight({
  bash: common.bash, c: common.c, cpp: common.cpp, csharp: common.csharp, css: common.css,
  java: common.java, javascript: common.javascript, json: common.json, markdown: common.markdown,
  plaintext: common.plaintext, python: common.python, r: common.r, shell: common.shell,
  sql: common.sql, typescript: common.typescript, xml: common.xml,
})

/**
 * Colour and alignment are attribute strings a student controls: the server
 * stores event steps as sent, and the replay applies them. Tiptap's own
 * renderers paste the value straight into a style attribute, so a forged step
 * with color "red; position: fixed; inset: 0" could hide or cover text in the
 * instructor's report. These guards act only when rendering to the DOM: the
 * document JSON, the stored record and the replay keep the value unchanged.
 *
 * The colour allowlist is a character set, not a list of formats, so it keeps
 * every value a browser hands the editor on paste (Color.parseHTML reads the
 * normalised element.style.color: rgb(), named colours, oklch(), var(), …).
 * It has no ';', ':', '!', braces, quotes or backslashes, so a value can never
 * end the colour declaration and start another one.
 */
const SAFE_CSS_COLOR = /^[#a-z0-9(),.%/+\-\s]{1,200}$/i
export function isSafeCssColor(value: unknown): value is string {
  return typeof value === 'string' && SAFE_CSS_COLOR.test(value)
}

const SafeColor = Color.extend({
  addGlobalAttributes() {
    return [
      {
        types: this.options.types,
        attributes: {
          color: {
            default: null,
            // Unchanged from @tiptap/extension-color, so paste keeps working.
            parseHTML: (element) => element.style.color?.replace(/['"]+/g, ''),
            renderHTML: (attributes) => (isSafeCssColor(attributes.color) ? { style: `color: ${attributes.color}` } : {}),
          },
        },
      },
    ]
  },
})

const SafeTextAlign = TextAlign.extend({
  addGlobalAttributes() {
    const { types, alignments, defaultAlignment } = this.options
    return [
      {
        types,
        attributes: {
          textAlign: {
            default: defaultAlignment,
            parseHTML: (element) => {
              const alignment = element.style.textAlign
              return alignments.includes(alignment) ? alignment : defaultAlignment
            },
            // Only the alignments the toolbar offers ever reach the DOM.
            renderHTML: (attributes) =>
              typeof attributes.textAlign === 'string' && alignments.includes(attributes.textAlign)
                ? { style: `text-align: ${attributes.textAlign}` }
                : {},
          },
        },
      },
    ]
  },
})

/** A link's `class` comes straight from pasted HTML (getAttribute('class'))
 *  or from a forged step. Rendered, it would apply this app's own utility
 *  classes ("hidden", "sr-only", "fixed inset-0") to the student's text. The
 *  editor never sets one itself, so it is kept in the JSON and not rendered. */
const SafeLink = Link.extend({
  addAttributes() {
    const parent = this.parent?.() ?? {}
    return { ...parent, class: { ...(parent as Record<string, object>).class, renderHTML: () => ({}) } }
  },
})

/** A code block's language becomes a class name ("language-python"). Typed
 *  (```python) and pasted (class="language-x") languages are single tokens,
 *  so anything with spaces or punctuation beyond these is not rendered. */
const SAFE_LANGUAGE = /^[\w+#.-]{1,64}$/
const SafeCodeBlock = CodeBlockLowlight.extend({
  renderHTML({ node, HTMLAttributes }) {
    const language: unknown = node.attrs.language
    return [
      'pre',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes),
      ['code', { class: typeof language === 'string' && SAFE_LANGUAGE.test(language) ? this.options.languageClassPrefix + language : null }, 0],
    ]
  },
})

/** A stored column width as Tiptap would use it, or 0 for anything that is
 *  not a plain positive number (a forged string would otherwise be added into
 *  the table's style text). */
function columnWidth(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}
function columnSpan(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 1000 ? value : 1
}

/** Table.renderHTML (used for read-only views such as the report) with the
 *  column group rebuilt from numeric widths only. Same output as Tiptap's
 *  createColGroup for every real document. */
const SafeTable = Table.extend({
  renderHTML({ node, HTMLAttributes }) {
    const cellMinWidth: number = this.options.cellMinWidth
    let totalWidth = 0
    let fixedWidth = true
    const cols: Array<[string, { style: string }]> = []
    const row = node.firstChild
    if (row) {
      for (let i = 0; i < row.childCount; i += 1) {
        const { colspan, colwidth } = row.child(i).attrs as { colspan: unknown; colwidth: unknown }
        const widths = Array.isArray(colwidth) ? colwidth : []
        for (let j = 0; j < columnSpan(colspan); j += 1) {
          const width = columnWidth(widths[j])
          totalWidth += width || cellMinWidth
          if (!width) fixedWidth = false
          cols.push(['col', { style: width ? `width: ${Math.max(width, cellMinWidth)}px` : `min-width: ${cellMinWidth}px` }])
        }
      }
    }
    const style = fixedWidth ? `width: ${totalWidth}px` : `min-width: ${totalWidth}px`
    const table = [
      'table',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { style }),
      ['colgroup', {}, ...cols],
      ['tbody', 0],
    ] as unknown as DOMOutputSpec
    return this.options.renderWrapper ? ['div', { class: 'tableWrapper' }, table] : table
  },
})

export const extensions = [
  StarterKit.configure({
    codeBlock: false, // replaced by CodeBlockLowlight
    heading: { levels: [1, 2, 3, 4] },
  }),
  Underline,
  SafeLink.configure({
    openOnClick: false,
    // Off, as in the quiz: autolink adds its mark in an APPENDED transaction.
    // The recorder now folds appended changes into the event that caused
    // them (src/editor/extensions/appendedTransactions.ts), but a typed URL
    // staying plain text loses nothing (links do not open on click here),
    // and it keeps every recorded editor's document identical to its replay
    // even where that observer is not installed.
    autolink: false,
    HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' },
  }),
  SafeTextAlign.configure({
    types: ['heading', 'paragraph'],
    alignments: ['left', 'center', 'right', 'justify'],
  }),
  SafeTable.configure({ resizable: true }),
  TableRow,
  TableHeader,
  TableCell,
  Image.configure({ inline: false, allowBase64: true }),
  TaskList,
  TaskItem.configure({ nested: true }),
  CharacterCount,
  Placeholder.configure({
    placeholder: ({ node }) => {
      if (node.type.name === 'heading') return 'Heading…'
      return 'Start writing, or press "/" for commands…'
    },
  }),
  Typography,
  Highlight.configure({ multicolor: false }),
  Subscript,
  Superscript,
  TextStyle,
  SafeColor,
  SafeCodeBlock.configure({ lowlight }),
]
