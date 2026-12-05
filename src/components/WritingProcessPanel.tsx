import type { WritingProcess } from '../lib/writingProcess'
import { HelpTip } from './HelpTip'
import { DisclosureButton, usePanelExpanded } from './PanelDisclosure'

/**
 * Plain labels for the revision counts, each with the precise research term
 * and its definition one keyboard-reachable click away. Wording follows what
 * computeWritingProcess actually counts (scopeOf and the replacement branch in
 * src/lib/writingProcess.ts), not the older labels.
 */
export const REVISION_ROWS: ReadonlyArray<{
  key: string
  plain: string
  term: string
  definition: string
  value: (p: WritingProcess) => number
}> = [
  {
    key: 'single_character',
    plain: 'One character removed',
    term: 'Single-character removal spans',
    definition: 'A removal of exactly one character, such as a single Backspace. Deletions within two seconds of each other at the same spot count as one removal.',
    value: (p) => p.revisions.single_character,
  },
  {
    key: 'single_fragment',
    plain: 'Part of a word, or one word, removed',
    term: 'Single-fragment removal spans',
    definition: 'A removal of more than one character that stays inside one word (it may include a space beside it).',
    value: (p) => p.revisions.single_fragment,
  },
  {
    key: 'multiword',
    plain: 'Several words removed',
    term: 'Removal spans crossing words',
    definition: 'A removal that spans a space between two words, within one paragraph.',
    value: (p) => p.revisions.multiword,
  },
  {
    key: 'paragraph_boundary',
    plain: 'Removal across a paragraph break',
    term: 'Removal spans crossing paragraphs',
    definition: 'A removal that includes a line or paragraph break.',
    value: (p) => p.revisions.paragraph_boundary,
  },
  {
    key: 'multiple_regions',
    plain: 'One edit changing several places',
    term: 'Edits affecting multiple regions',
    definition: 'A single edit that removed text in more than one place at once, for example a multi-place replace.',
    value: (p) => p.revisions.multiple_regions,
  },
  {
    key: 'replacements',
    plain: 'Text typed over or replaced in one step',
    term: 'Replacements within one transaction',
    definition: 'One typing edit that both removed and inserted text, such as selecting a word and typing over it, an autocorrection, or an input-method composition. Equal-length swaps count too.',
    value: (p) => p.replacementTransactions,
  },
  {
    key: 'earlier_text',
    plain: 'Went back to revise earlier text',
    term: 'Revision episodes in earlier text',
    definition: 'A removal that started before the point where the previous typing ended: the writer moved back into text already written.',
    value: (p) => p.earlierTextEpisodes,
  },
]

/** One line for the collapsed panel. Counts only; never an interpretation. */
export function revisionSummary(process: WritingProcess): string {
  if (process.status === 'unavailable') return 'Revision evidence is unavailable for this recording.'
  const n = process.revisionEpisodes
  const back = process.earlierTextEpisodes
  const head = n === 0
    ? 'No removals were recorded in the typed text.'
    : `${n} revision${n === 1 ? '' : 's'} recorded${back > 0 ? `, ${back} of them further back in the text` : ''}.`
  return process.status === 'partial' ? `${head} Partial recording: counts cover only part of the session.` : head
}

/** Descriptive process evidence only. Never interprets absence of revision as copying. */
export function WritingProcessPanel({ process, onReplay }: { process: WritingProcess; onReplay: () => void }) {
  const [expanded, toggle] = usePanelExpanded('revision-detail')
  return <section aria-labelledby="writing-process-heading" className="mb-5 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1 basis-56">
        <h2 id="writing-process-heading" className="text-sm font-semibold text-slate-800 dark:text-slate-100">Revision detail</h2>
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">{revisionSummary(process)}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <DisclosureButton expanded={expanded} onToggle={toggle} controls="writing-process-body" what="revision details" />
        <button type="button" onClick={onReplay} className="rounded-md border border-slate-200 px-3 py-2 text-xs font-medium text-indigo-600 hover:bg-slate-50 dark:border-slate-700 dark:text-indigo-300 dark:hover:bg-slate-800">Inspect recording</button>
      </div>
    </div>
    <div id="writing-process-body" hidden={!expanded}>
      <p className="mt-2 text-xs text-slate-600 dark:text-slate-300">{process.status === 'unavailable'
        ? 'Revision evidence is unavailable for this recording.'
        : process.status === 'partial' ? 'Partial recording: the counts below cover only the events that replayed before the first error.'
        : 'Observed edits in the recorded writing process.'}</p>
      {process.status !== 'unavailable' && <>
        <dl className="mt-3 grid grid-cols-1 gap-x-8 gap-y-2 text-xs sm:grid-cols-2">
          {REVISION_ROWS.map((row) => <div key={row.key} className="flex justify-between gap-3">
            <dt className="flex items-center gap-1 text-slate-600 dark:text-slate-400">
              {row.plain}
              <HelpTip topic={row.plain}><span className="font-semibold">Research term: {row.term}.</span> {row.definition}</HelpTip>
            </dt>
            <dd className="font-medium tabular-nums text-slate-800 dark:text-slate-200">{row.value(process)}</dd>
          </div>)}
        </dl>
        <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">{process.coverage.replayedInputEvents} of {process.coverage.inputEvents} typing edits replayed. {process.removedChars} characters removed; {process.insertedChars} inserted. Counts exclude paste and undo/redo changes. The five removal sizes do not overlap each other; the last two rows can overlap them.</p>
      </>}
      <p className="mt-3 text-xs leading-relaxed text-slate-500 dark:text-slate-400">Consecutive adjacent deletions at most two seconds apart count as one removal. A fragment may be part of a word; larger removals do not necessarily change meaning. These observations cannot distinguish a spelling correction from a change of idea, or establish whether text was composed or transcribed. Prepared writing, transcription of personal notes, language proficiency and assistive input can produce similar patterns.</p>
    </div>
  </section>
}
