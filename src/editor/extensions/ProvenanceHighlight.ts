/**
 * Instructor-only Type Flow overlay.
 *
 * Renders the per-category split as INLINE DECORATIONS over the read-only
 * instructor editor — it never mutates the document (export/replay stay
 * clean), and it rides along through any doc change via DecorationSet.map.
 * The view computes spans with computeProvenance(), derives categories
 * (typed / internal AI / attributed / unattributed / residual), and pushes a
 * built DecorationSet in via a meta transaction.
 *
 * Deletion ghosts are struck through IN THE COLOR OF
 * THE DELETED CONTENT'S OWN CATEGORY (red+strikethrough = removed
 * unattributed paste). Colors come from CATEGORY_META (single source of
 * truth) as inline styles, with a colored underline for redundancy.
 */
import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { Node as PMNode } from '@tiptap/pm/model'
import type { DeletionRun, ProvenanceSpan } from '../../lib/provenance'
import type { Source } from '../../lib/api'
import { clock } from '../../lib/dateFormat'
import {
  CATEGORY_META,
  categorizeSpan,
  categorizeDeletion,
  type Category,
} from '../../lib/categories'

export const provenanceKey = new PluginKey<DecorationSet>('provenanceHighlight')

export type CategoryRenderOptions = {
  /** Categories to NOT decorate (render as plain text). */
  hidden?: Set<Category>
  /** If set, every other category renders dimmed (donut deep-link focus). */
  focus?: Category | null
}

function fmtClock(ts: number): string {
  if (!ts) return ''
  return clock(ts)
}

/** Build the category highlight decoration set for the final document. */
export function buildCategoryDecorations(
  doc: PMNode,
  spans: ProvenanceSpan[],
  sources: Source[],
  options: CategoryRenderOptions = {},
): DecorationSet {
  const { hidden, focus } = options
  const docSize = doc.content.size
  const decos: Decoration[] = []

  for (const span of spans) {
    const cat = categorizeSpan(span, sources)
    if (hidden?.has(cat)) continue
    const from = Math.max(0, Math.min(span.from, docSize))
    const to = Math.max(0, Math.min(span.to, docSize))
    if (to <= from) continue

    const meta = CATEGORY_META[cat]
    const dimmed = focus != null && focus !== cat
    const style = dimmed
      ? 'opacity: 0.25;'
      : `background-color: ${meta.bg}; border-bottom: 2px solid ${meta.color}; border-radius: 2px;`
    const whenPart = span.firstTs ? ` · ${fmtClock(span.firstTs)}` : ''

    decos.push(
      Decoration.inline(from, to, {
        class: `cat ${meta.cls}`,
        'data-category': cat,
        'data-ts': String(span.firstTs || ''),
        style,
        title: `${meta.label}${whenPart}`,
      }),
    )
  }

  return DecorationSet.create(doc, decos)
}

/**
 * Deletion ghost overlay: each removed run is shown inline as a struck-through
 * widget at the spot where it was deleted, tinted by the category of the
 * deleted content. Widgets render content that isn't part of the document, so
 * the canonical text stays clean.
 */
export function buildDeletionDecorations(
  doc: PMNode,
  runs: DeletionRun[],
  sources: Source[],
): DecorationSet {
  const docSize = doc.content.size
  const decos: Decoration[] = []
  // Long ghosts collapse to a pill (click to expand) so a heavily revised
  // document stays readable; short ghosts render inline like a suggestion.
  const PILL_THRESHOLD = 80
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]
    const cat = categorizeDeletion(run, sources)
    const meta = CATEGORY_META[cat]
    const pos = Math.max(0, Math.min(run.finalPos, docSize))
    const when = run.ts ? fmtClock(run.ts) : ''
    const title = `Deleted ${meta.label.toLowerCase()}${when ? ` · ${when}` : ''}${
      run.chars ? ` · ${run.chars} chars` : ''
    }`
    decos.push(
      Decoration.widget(
        pos,
        () => {
          const span = document.createElement('span')
          span.className = `cat-deleted ${meta.cls}`
          span.setAttribute('data-deletion', '1')
          span.setAttribute('data-category', cat)
          span.title = title

          const renderFull = () => {
            span.textContent = run.text
            span.style.backgroundColor = meta.bg
            span.style.textDecoration = 'line-through'
            span.style.textDecorationColor = meta.color
            span.style.textDecorationThickness = '2px'
            span.style.opacity = '0.85'
            span.style.borderRadius = '2px'
            span.style.cursor = run.chars > PILL_THRESHOLD ? 'pointer' : ''
            span.style.padding = ''
            span.style.fontSize = ''
            span.style.fontFamily = ''
            span.style.whiteSpace = ''
            span.style.border = ''
          }
          const renderPill = () => {
            span.textContent = `✕ ${run.chars.toLocaleString()} ch deleted (${meta.short.toLowerCase()})`
            span.style.backgroundColor = meta.bg
            span.style.textDecoration = 'none'
            span.style.border = `1px solid ${meta.color}`
            span.style.color = meta.color
            span.style.borderRadius = '999px'
            span.style.padding = '0 8px'
            span.style.fontSize = '11px'
            span.style.fontFamily = 'Inter, system-ui, sans-serif'
            span.style.whiteSpace = 'nowrap'
            span.style.cursor = 'pointer'
            span.style.opacity = '1'
          }

          let expanded = run.chars <= PILL_THRESHOLD
          if (expanded) renderFull()
          else renderPill()
          if (run.chars > PILL_THRESHOLD) {
            span.addEventListener('click', (e) => {
              e.stopPropagation()
              expanded = !expanded
              if (expanded) renderFull()
              else renderPill()
            })
          }
          return span
        },
        { side: -1, key: `del-${i}-${pos}` },
      ),
    )
  }
  return DecorationSet.create(doc, decos)
}

export const ProvenanceHighlight = Extension.create({
  name: 'provenanceHighlight',

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: provenanceKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, old) {
            const meta = tr.getMeta(provenanceKey) as DecorationSet | null | undefined
            if (meta !== undefined && meta !== null) return meta
            return old.map(tr.mapping, tr.doc)
          },
        },
        props: {
          decorations(state) {
            return provenanceKey.getState(state)
          },
        },
      }),
    ]
  },
})
