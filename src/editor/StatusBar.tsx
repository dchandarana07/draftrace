import { useEffect, useReducer, useState } from 'react'
import type { Editor } from '@tiptap/react'
import { Check, CircleDashed, CloudOff, Eye } from '../ui/icons'
import { docStats } from './docStats'
import { HelpTip } from '../components/HelpTip'
import type { ServerSync } from '../hooks/useAutosave'

export type SaveState = 'idle' | 'saving' | 'saved' | 'error'

type Props = {
  editor: Editor | null
  /** The save to THIS browser (useAutosave). */
  saveState: SaveState
  lastSavedAt: number | null
  /** Whether the writing has reached the server (useServerSync). Omitted:
   *  treated as reaching it, the old behaviour. */
  sync?: ServerSync
  /** For 'stalled': when the server last took anything. */
  unsentSince?: number | null
  /** For 'stopped': the recorder's own short reason (recorderStoppedCopy). */
  stoppedLabel?: string
  /** A short reason shown at the end of the bar (why Submit is unavailable),
   *  visible on touch screens where a tooltip never appears. */
  note?: string | null
  /** Assignment work is visible to the instructor; a personal document is not
   *  in any instructor's submissions, but the site administrator's overview
   *  lists it under "Other sessions (no assignment)". The disclosure says which. */
  forAssignment?: boolean
}

function relativeTime(ts: number, now: number): string {
  const diff = Math.max(0, now - ts)
  if (diff < 2_000) return 'just now'
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  return `${Math.floor(diff / 3_600_000)}h ago`
}

/** What the student is told about recording, in the bar they look at while
 *  writing. Plain and complete — no live speed gauge beside it (a running
 *  words-per-minute readout next to "your instructor can see this" read as
 *  being watched, and it is not what the instructor sees anyway). */
export function recordingDisclosure(forAssignment: boolean): string {
  return forAssignment
    ? 'Your writing process (typing, pasting, edits and timing) is recorded and visible to your instructor.'
    : 'Your writing process (typing, pasting, edits and timing) is recorded. This personal document is not part of an assignment, so instructors do not see it in their submissions; the site administrator can still see it.'
}

export type SaveTone = 'ok' | 'neutral' | 'busy' | 'warn' | 'error'

/**
 * What a screen reader hears for the save line. The visible label ticks
 * ("Saved · 11s ago", "for 3 min"); a polite live region speaks on every text
 * change, so a blind student was interrupted every 10 seconds while writing.
 * This text changes only when the state does. Pure, for tests.
 */
export function spokenSave(save: { tone: SaveTone; label: string }, sync?: ServerSync): string {
  if (save.tone === 'ok') return 'Saved'
  if ((sync ?? 'synced') === 'stalled' && save.tone === 'warn') {
    return 'Not sent to the server yet · saved in this browser, keep this tab open'
  }
  return save.label
}

/**
 * What the save line says. Green "Saved" only when this browser has the
 * latest text AND the server has everything the recorder captured; a local
 * save alone never reads as saved while the work is still on its way, offline
 * or not getting through. Pure, for tests.
 */
export function describeSave(o: {
  saveState: SaveState
  lastSavedAt: number | null
  sync?: ServerSync
  unsentSince?: number | null
  stoppedLabel?: string
  now: number
}): { tone: SaveTone; label: string; detail: string } {
  const sync = o.sync ?? 'synced'
  if (sync === 'stopped') {
    return { tone: 'error', label: o.stoppedLabel ?? 'Not saving', detail: 'New changes are not being saved. See the message above the editor.' }
  }
  if (o.saveState === 'error') {
    return sync === 'synced'
      ? { tone: 'warn', label: 'Saved on the server · no copy in this browser', detail: 'Your writing reached the server, but this browser could not keep its own copy.' }
      : { tone: 'error', label: 'Not saved yet · keep this tab open', detail: 'This browser could not save a copy and the server does not have your latest writing yet. Keep this tab open.' }
  }
  if (sync === 'offline') {
    return { tone: 'warn', label: 'Offline · saved in this browser, will send when you reconnect', detail: 'No connection. Keep writing: everything is kept in this browser and sent when you are back online. Keep this tab open and stay on this device until it says Saved.' }
  }
  if (sync === 'stalled') {
    const minutes = o.unsentSince != null ? Math.max(1, Math.floor((o.now - o.unsentSince) / 60_000)) : null
    return {
      tone: 'warn',
      label: `Not sent to the server${minutes ? ` for ${minutes} min` : ''} · saved in this browser, keep this tab open`,
      detail: 'Your recent writing has not reached the server yet. It is kept in this browser. Keep this tab open and do not switch devices until this says Saved.',
    }
  }
  if (sync === 'local') {
    return { tone: 'warn', label: 'Saved in this browser only', detail: 'This document is not connected to the server, so it is kept only in this browser.' }
  }
  if (o.saveState === 'saving') return { tone: 'busy', label: 'Saving…', detail: 'Saving your latest changes…' }
  // In this browser, and on its way to the server (the normal upload rhythm).
  if (sync === 'saving') return { tone: 'busy', label: 'Saving…', detail: 'Sending your latest changes to the server…' }
  if (sync === 'checking') {
    return { tone: 'neutral', label: 'Saved in this browser', detail: 'Your writing is kept in this browser.' }
  }
  if (sync === 'sending') {
    return { tone: 'busy', label: 'Saved in this browser · sending…', detail: 'Your latest writing is kept in this browser and is being sent to the server.' }
  }
  return {
    tone: 'ok',
    label: o.lastSavedAt ? `Saved · ${relativeTime(o.lastSavedAt, o.now)}` : 'Saved',
    detail: 'Everything you have written is saved on the server.',
  }
}

/**
 * The bar under the editor: save state, the document's one word count (the
 * same definition the instructor report uses, src/editor/docStats.ts), and
 * the recording disclosure.
 */
export function StatusBar({ editor, saveState, lastSavedAt, sync, unsentSince, stoppedLabel, note, forAssignment = true }: Props) {
  // Tick a local clock every 10s so the "saved Xs ago" label keeps updating
  // even when the editor isn't being typed in (no parent re-renders).
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 10_000)
    return () => window.clearInterval(t)
  }, [])
  // Recount on every document change, without relying on the parent to
  // re-render for each keystroke.
  const [, bump] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!editor) return
    editor.on('update', bump)
    return () => { editor.off('update', bump) }
  }, [editor])
  const stats = editor && !editor.isDestroyed ? docStats(editor.state.doc) : { words: 0, characters: 0, readMinutes: 0 }

  const save = describeSave({ saveState, lastSavedAt, sync, unsentSince, stoppedLabel, now })
  const icon =
    save.tone === 'busy' ? (
      <CircleDashed size={13} className="animate-spin" aria-hidden />
    ) : save.tone === 'error' ? (
      <CloudOff size={13} className="text-red-500" aria-hidden />
    ) : save.tone === 'neutral' ? (
      <Check size={13} className="text-slate-400" aria-hidden />
    ) : save.tone === 'warn' ? (
      <CloudOff size={13} className="text-amber-600 dark:text-amber-400" aria-hidden />
    ) : (
      <Check size={13} className="text-emerald-600 dark:text-emerald-400" aria-hidden />
    )

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-slate-200 bg-white/80 px-4 py-1.5 text-xs text-slate-600 backdrop-blur dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-300">
      {/* The visible line ticks ("Saved · 11s ago"), so it is not the live
          region: the sr-only status beside it speaks only state changes. */}
      <div className="flex min-w-0 items-center gap-1">
        <div className="flex min-w-0 items-center gap-1.5" aria-hidden title={save.detail} data-save-tone={save.tone}>
          {icon}
          <span className={save.tone === 'warn' ? 'text-amber-800 dark:text-amber-200' : save.tone === 'error' ? 'text-red-700 dark:text-red-300' : undefined}>{save.label}</span>
        </div>
        {/* The detail without a mouse: the title above is hover-only. */}
        <HelpTip topic="saving">{save.detail}</HelpTip>
      </div>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="save-spoken">{spokenSave(save, sync)}</span>
      {note && <p className="text-slate-500 dark:text-slate-400" data-testid="submit-note">{note}</p>}
      {/* Not a live region: a count announced on every keystroke drowns out
          the writing for a screen-reader user. */}
      <div className="flex items-center gap-3 tabular-nums" data-testid="doc-stats">
        <span>{stats.words.toLocaleString()} {stats.words === 1 ? 'word' : 'words'}</span>
        <span className="hidden sm:inline">{stats.characters.toLocaleString()} {stats.characters === 1 ? 'character' : 'characters'}</span>
        {stats.readMinutes > 0 && <span className="hidden md:inline">{stats.readMinutes} min read</span>}
      </div>
      <p className="flex basis-full items-start gap-1.5 text-slate-600 dark:text-slate-300 lg:basis-auto">
        <Eye size={13} className="mt-px shrink-0" aria-hidden />
        <span>{recordingDisclosure(forAssignment)}</span>
      </p>
    </div>
  )
}
