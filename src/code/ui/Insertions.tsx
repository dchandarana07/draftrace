/**
 * The insertions worth a look: every paste from outside, and text with no
 * captured cause or written by the workspace, with what the student said
 * about it and how much of it is still in the final files.
 */
import { useMemo, useState } from 'react'
import { noteBy, WORKSPACE_NOTE_PREFIX, type NoteEvent } from '../../lib/code/protocol'
import type { OriginKind } from '../../lib/code/origin'
import { LIST_MIN_NONSPACE, type AttemptIndex, type Insertion } from '../attemptIndex'
import { clock, num, plural, sameDay, when } from '../format'
import { NOTE_KIND_LABEL, ORIGIN_META, detailWords, insertionLabel, originMeans } from '../originMeta'
import { ArrowLeft } from '../../ui/icons'
import { Swatch } from './bits'
import { CodeView } from './CodeView'
import { languageOf } from '../highlight'

export type Viewer = 'instructor' | 'student'

/** How much of an insertion is in the final files, in non-space characters. */
export function survivalText(ins: Insertion): string {
  const now = ins.survivingNonSpace
  const was = ins.nonSpace
  if (was === 0) return ins.surviving > 0 ? 'still in the final files' : 'not in the final files'
  if (now === 0) return 'none of it is in the final files'
  if (now > was) return `copied inside the workspace afterwards: ${num(now)} characters from it are in the final files`
  if (now === was) return `all ${num(was)} characters still in the final files`
  return `${num(now)} of ${num(was)} characters still in the final files`
}

/**
 * Where an insertion is, as one line number: where its text is in the final files (the code
 * beside the list shows the final files, and its margin names that line), with the line it
 * went in at when the text has moved since (lines added above it, say).
 */
export function whereWords(ins: Pick<Insertion, 'file' | 'line' | 'whereNow'>): string {
  const now = ins.whereNow.find((w) => w.file === ins.file)
  if (!now || now.from === ins.line) return `line ${ins.line}`
  return `line ${now.from === now.to ? now.from : `${now.from}–${now.to}`} now (went in at line ${ins.line})`
}

/** A note, with who wrote it. A workspace note is what the workspace itself
 *  saw (text copied from its instructions, already in the files, printed by
 *  the program); it is drawn apart from the student's own words. */
/** `check`: the server's own check of a workspace note's fact (undefined: not checked by an older
 *  server; 'unchecked': past the work the server allows for one record). */
function NoteLine({ note, viewer, showTime, check }: { note: NoteEvent; viewer: Viewer; showTime?: boolean; check?: boolean | null | 'unchecked' }) {
  if (noteBy(note) === 'workspace') {
    const text = (note.text ?? '').startsWith(WORKSPACE_NOTE_PREFIX) ? (note.text ?? '').slice(WORKSPACE_NOTE_PREFIX.length).trim() : note.text
    return (
      <div className="rounded-md border border-dashed border-slate-300 bg-slate-50 px-2.5 py-1.5 dark:border-slate-600 dark:bg-slate-800/50" data-note-by="workspace">
        <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
          Noted by the workspace, not by {viewer === 'student' ? 'you' : 'the student'}
          {showTime && <span className="font-normal text-slate-500 dark:text-slate-400"> · {when(note.ts)}</span>}
        </p>
        {text && <p className="mt-0.5 text-[12.5px] leading-snug text-slate-600 dark:text-slate-300">{text.replace(/^./, (c) => c.toUpperCase())}</p>}
        {check !== undefined && (
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400" data-note-check={String(check)}>
            {check === true
              ? 'The server checked this against what it holds, and found it so.'
              : check === false
                ? 'The server checked this against what it holds, and it does not hold.'
                : check === 'unchecked'
                  ? 'The server did not check this: the record has more to check than it checks for one record.'
                  : note.fact === 'in-files'
                    ? 'The server could not check this: the record stops replaying before this paste.'
                    : 'The server could not check this: the workspace showed more than the server keeps.'}
          </p>
        )}
      </div>
    )
  }
  if (note.kind === 'skipped') {
    return <p className="text-xs text-slate-500 dark:text-slate-400" data-note-by="student">{viewer === 'student' ? 'You chose not to add a note.' : 'The student chose not to add a note.'}</p>
  }
  return (
    <div className="border-l-2 border-slate-300 pl-2.5 dark:border-slate-600" data-note-by="student">
      <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
        {NOTE_KIND_LABEL[note.kind] ?? note.kind}
        {showTime && <span className="font-normal text-slate-500 dark:text-slate-400"> · {when(note.ts)}</span>}
      </p>
      {note.text && <p className="mt-0.5 text-[13px] leading-snug text-slate-700 dark:text-slate-200">{note.text}</p>}
    </div>
  )
}

export { NoteLine }

export function InsertionList({ index, onOpen, picked, viewer }: { index: AttemptIndex; onOpen: (ins: Insertion) => void; picked: Insertion | null; viewer: Viewer }) {
  const kinds = useMemo(() => [...new Set(index.insertions.map((i) => i.kind))], [index])
  const [only, setOnly] = useState<OriginKind | null>(null)
  const shown = only ? index.insertions.filter((i) => i.kind === only) : index.insertions
  const multiDay = index.sittings.length > 1 && !sameDay(index.sittings[0].startTs, index.sittings[index.sittings.length - 1].endTs)
  return (
    <div>
      <p className="px-4 pt-3 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
        Listed here: every paste from outside the workspace, every paste or drop whose earlier origin could not be traced, text with an unknown cause, text a program run or the workspace wrote, and completions or editor commands of {LIST_MIN_NONSPACE} characters or more.
        {index.unlisted.count > 0 && (
          <>
            {' '}
            {plural(index.unlisted.count, 'shorter completion or editor command', 'shorter completions and editor commands')} {index.unlisted.count === 1 ? 'is' : 'are'} counted in the totals but not listed.
          </>
        )}
        {' '}Counts leave out spaces and line breaks.
      </p>
      {kinds.length > 1 && (
        <div className="flex flex-wrap gap-1 px-4 pt-2.5" role="group" aria-label="Show only">
          <FilterButton on={only === null} onClick={() => setOnly(null)}>
            All {index.insertions.length}
          </FilterButton>
          {kinds.map((k) => (
            <FilterButton key={k} on={only === k} onClick={() => setOnly(only === k ? null : k)}>
              <Swatch kind={k} /> {ORIGIN_META[k].label} {index.insertions.filter((i) => i.kind === k).length}
            </FilterButton>
          ))}
        </div>
      )}
      {shown.length === 0 ? (
        <p className="px-4 py-8 text-center text-sm text-slate-500 dark:text-slate-400">
          {index.events.length === 0 ? 'Nothing has been recorded yet.' : 'Nothing was pasted from outside, and every change has a captured cause.'}
        </p>
      ) : (
        <ol className="mt-2 divide-y divide-slate-100 dark:divide-slate-800">
          {shown.map((ins) => (
            <li key={ins.seq}>
              <button
                type="button"
                onClick={() => onOpen(ins)}
                aria-current={picked?.seq === ins.seq ? 'true' : undefined}
                className={`block w-full px-4 py-3 text-left hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-none dark:hover:bg-slate-800/60 dark:focus-visible:bg-slate-800/60 ${
                  picked?.seq === ins.seq ? 'bg-indigo-50/60 dark:bg-indigo-950/30' : ''
                }`}
              >
                <div className="flex items-baseline gap-2">
                  <Swatch kind={ins.kind} className="translate-y-px" />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-slate-800 dark:text-slate-100">{insertionLabel(ins, viewer)}</span>
                  <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-slate-500 dark:text-slate-400">{multiDay ? when(ins.ts) : clock(ins.ts)}</span>
                </div>
                <p className="mt-0.5 pl-[18px] text-xs text-slate-600 dark:text-slate-300">
                  {plural(ins.nonSpace, 'character')}
                  {ins.lines > 1 && `, ${plural(ins.lines, 'line')}`} · <span className="font-mono text-[11.5px]">{ins.file}</span>, {whereWords(ins)}
                  {ins.seqs.length > 1 && ` · ${ins.seqs.length} edits in a row`}
                </p>
                <p className="mt-0.5 pl-[18px] text-xs text-slate-500 dark:text-slate-400">
                  {(ins.kind === 'unknown' || ins.detail === 'program input') && ins.detail && `${(detailWords(ins.detail) ?? '').replace(/^./, (c) => c.toUpperCase())}. `}
                  {survivalText(ins).replace(/^./, (c) => c.toUpperCase())}.
                </p>
                <div className="mt-1.5 space-y-1.5 pl-[18px]">
                  {ins.notes.map((n) => <NoteLine key={n.seq} note={n} viewer={viewer} check={index.noteChecks.get(n.seq)} />)}
                  {/* Text a program wrote from its pasted input is not a paste the workspace asks about. */}
                  {ins.kind === 'paste.external' && ins.detail !== 'program input' && !ins.notes.some((n) => noteBy(n) === 'student') && (
                    <p className="text-xs text-slate-500 dark:text-slate-400">{ins.notes.length ? `No note from ${viewer === 'student' ? 'you' : 'the student'}` : 'No note'}</p>
                  )}
                </div>
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

function FilterButton({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11.5px] ${
        on
          ? 'border-slate-800 bg-slate-800 text-white dark:border-slate-200 dark:bg-slate-200 dark:text-slate-900'
          : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
      }`}
    >
      {children}
    </button>
  )
}

export function InsertionDetail({
  ins,
  index,
  language,
  viewer,
  onBack,
  onShowMoment,
  onShowNow,
}: {
  ins: Insertion
  index: AttemptIndex
  language: string
  viewer: Viewer
  onBack: () => void
  onShowMoment: () => void
  onShowNow: (file: string, line: number) => void
}) {
  const label = insertionLabel(ins, viewer)
  const whose = viewer === 'student' ? 'your' : 'the student’s'
  // Text labelled 'system' is either the program's writing or the workspace's own; say which.
  const means = ins.kind !== 'system' ? originMeans(ins.kind, viewer)
    : ins.detail === 'run' ? `Text ${whose} program wrote to a file during a run. It is the program’s output, not typed; what the program read as input is in the record of that run.`
      : 'Text the workspace wrote itself: a file reloaded, restored or renamed.'
  const detail = ins.detail === 'run' ? null : detailWords(ins.detail)
  const studentNotes = ins.notes.filter((n) => noteBy(n) === 'student')
  const workspaceNotes = ins.notes.filter((n) => noteBy(n) === 'workspace')
  return (
    <div className="cr-fade" role="region" aria-label="Insertion detail">
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-4 py-2 dark:border-slate-800">
        <button type="button" onClick={onBack} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:text-slate-400">
          <ArrowLeft size={12} /> All insertions
        </button>
        <span className="text-[11px] tabular-nums text-slate-500 dark:text-slate-400">event {num(ins.seq)}</span>
      </div>
      <div className="space-y-3 px-4 py-3">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
            <Swatch kind={ins.kind} /> {label}
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">{means}</p>
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
          <dt className="text-slate-500 dark:text-slate-400">When</dt>
          <dd className="tabular-nums text-slate-700 dark:text-slate-200">{when(ins.ts)}</dd>
          <dt className="text-slate-500 dark:text-slate-400">Where</dt>
          <dd className="text-slate-700 dark:text-slate-200">
            <span className="font-mono text-[11.5px]">{ins.file}</span>, line {ins.line}{whereWords(ins) !== `line ${ins.line}` && ' when it went in'}
          </dd>
          <dt className="text-slate-500 dark:text-slate-400">Size</dt>
          <dd className="tabular-nums text-slate-700 dark:text-slate-200">
            {plural(ins.nonSpace, 'character')} not counting spaces, {plural(ins.lines, 'line')}
            {ins.seqs.length > 1 && <span className="text-slate-500 dark:text-slate-400"> in {ins.seqs.length} edits in a row</span>}
          </dd>
          {detail && (
            <>
              <dt className="text-slate-500 dark:text-slate-400">Recorded</dt>
              <dd className="text-slate-700 dark:text-slate-200">{detail}</dd>
            </>
          )}
          <dt className="text-slate-500 dark:text-slate-400">Now</dt>
          <dd className="text-slate-700 dark:text-slate-200">
            {survivalText(ins).replace(/^./, (c) => c.toUpperCase())}
            {ins.whereNow.length > 0 && (
              <span className="mt-1 flex flex-wrap gap-1">
                {ins.whereNow.slice(0, 6).map((w, k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => onShowNow(w.file, w.from)}
                    className="rounded border border-slate-200 px-1.5 py-px font-mono text-[11px] text-indigo-700 hover:bg-indigo-50 dark:border-slate-700 dark:text-indigo-300 dark:hover:bg-indigo-950/40"
                  >
                    {w.file}:{w.from === w.to ? w.from : `${w.from}–${w.to}`}
                  </button>
                ))}
              </span>
            )}
          </dd>
        </dl>

        <div>
          <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
            {viewer === 'student' ? 'Your note' : 'Student’s note'}
          </p>
          {studentNotes.length ? (
            <div className="space-y-2">
              {studentNotes.map((n) => (
                <NoteLine key={n.seq} note={n} viewer={viewer} showTime={studentNotes.length > 1} />
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500 dark:text-slate-400">None was added.</p>
          )}
        </div>
        {workspaceNotes.length > 0 && (
          <div className="space-y-2">
            {workspaceNotes.map((n) => (
              <NoteLine key={n.seq} note={n} viewer={viewer} showTime={workspaceNotes.length > 1} check={index.noteChecks.get(n.seq)} />
            ))}
          </div>
        )}

        <div>
          <div className="mb-1 flex items-baseline justify-between">
            <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">As it went in</p>
            <button type="button" onClick={onShowMoment} className="text-xs font-medium text-indigo-700 hover:underline dark:text-indigo-300">
              Show this moment in the files
            </button>
          </div>
          <div className="space-y-2">
            {ins.pieces.map((p, k) => (
              <div key={k}>
                {ins.pieces.length > 1 && <p className="mb-0.5 text-[11px] text-slate-500 dark:text-slate-400">at line {p.line}</p>}
                <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700">
                  <CodeView
                    text={p.text}
                    runs={[{ n: p.text.length, kind: ins.kind, seq: ins.seq }]}
                    language={languageOf(ins.file, language)}
                    tint={false}
                    label={ins.pieces.length > 1 ? `Inserted text, piece ${k + 1}` : 'Inserted text'}
                    height={Math.min(320, p.text.split('\n').length * 20 + 10)}
                    firstLine={p.line}
                  />
                </div>
              </div>
            ))}
            {ins.pieces.length > 4 && <p className="text-xs text-slate-500 dark:text-slate-400">{ins.pieces.length} separate places.</p>}
          </div>
          {index.final.files[ins.file] === undefined && (
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{ins.file} is no longer in the final files.</p>
          )}
        </div>
      </div>
    </div>
  )
}
