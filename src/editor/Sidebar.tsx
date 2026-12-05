import { useEffect, useRef, useState } from 'react'
import { AI_INSERT_MAX_WORDS, aiInsertTransaction, canInsertAiAnswer } from './aiInsert'
import type { Editor } from '@tiptap/react'
import {
  Send,
  Sparkles,
  Square,
  BookMarked,
  Plus,
  PanelRightClose,
  Link2,
  Book,
  FileText,
  MessageCircle,
  StickyNote,
  User,
  HelpCircle,
  Trash2,
  Check,
} from '../ui/icons'
import { useChat, type AskAiStatus } from '../hooks/useChat'
import type { Source, SourceType } from '../lib/api'
import type { PendingPaste } from './PasteToast'
import { normalizeAiLevel, type AiLevel } from '../lib/aiLevel'
import { askAiCopyHint } from '../lib/studentUx'

type Tab = 'ask' | 'sources'

type Props = {
  editor: Editor | null
  /** Server session id — the chat transcript persists under it. */
  sessionId: string | null
  open: boolean
  tab: Tab
  onTabChange: (t: Tab) => void
  onClose: () => void
  sources: Source[]
  /** Recent pastes (newest first) — attribution stays possible after the toast. */
  recentPastes?: PendingPaste[]
  /** pasteTs values that already have a source attached. */
  attributedTs?: number[]
  onAttributePaste?: (p: PendingPaste) => void
  onAddManual?: () => void
  onDelete?: (sourceId: string) => void
  /** Blind quiz mode: Ask AI only — the Sources tab (a monitoring tell) is not rendered. */
  askOnly?: boolean
  /** Instructor turned Ask AI off for this assignment: Sources only. */
  hideAsk?: boolean
  /** The instructor's Ask AI level for this assignment (default Coach). The
   *  server enforces it; this only keeps the student-facing copy truthful. */
  aiLevel?: AiLevel
}

export function Sidebar({
  editor,
  sessionId,
  open,
  tab,
  onTabChange,
  onClose,
  sources,
  recentPastes = [],
  attributedTs = [],
  onAttributePaste,
  onAddManual,
  onDelete,
  askOnly = false,
  hideAsk = false,
  aiLevel,
}: Props) {
  if (!open) return null
  if (hideAsk) tab = 'sources'

  return (
    <aside
      // Phones: a full-screen panel over the editor (beside it, a fixed
      // 320px column left almost nothing to write in). Escape closes it there.
      // The quiz page makes the row below its header the containing block of
      // this fixed panel (src/pages/Quiz.tsx), so there the panel fills only
      // that row and the countdown stays visible; no offset is added here.
      className="fixed inset-0 z-40 flex flex-col bg-white dark:bg-slate-900 md:static md:inset-auto md:z-auto md:w-80 md:shrink-0 md:border-l md:border-slate-200 md:dark:border-slate-800"
      aria-label="Writing assistant sidebar"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !(window.matchMedia?.('(min-width: 768px)')?.matches ?? true)) onClose()
      }}
    >
      <header className="flex items-center justify-between border-b border-slate-200 px-2 dark:border-slate-800">
        <nav className="flex" role="tablist">
          {!hideAsk && <TabButton active={tab === 'ask'} onClick={() => onTabChange('ask')} icon={<Sparkles size={13} />} label="Ask AI" />}
          {!askOnly && (
            <TabButton active={tab === 'sources'} onClick={() => onTabChange('sources')} icon={<BookMarked size={13} />} label="Sources" badge={sources.length || undefined} />
          )}
        </nav>
        <button
          type="button"
          title="Close sidebar"
          aria-label="Close sidebar"
          onClick={onClose}
          className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <PanelRightClose size={15} />
        </button>
      </header>
      {tab === 'ask' ? (
        <AskTab editor={editor} sessionId={sessionId} neutralLabel={askOnly} aiLevel={aiLevel} />
      ) : (
        <SourcesTab sources={sources} recentPastes={recentPastes} attributedTs={attributedTs} onAttributePaste={onAttributePaste} onAddManual={onAddManual} onDelete={onDelete} />
      )}
    </aside>
  )
}

function TabButton({
  active,
  onClick,
  icon,
  label,
  badge,
}: {
  active: boolean
  onClick: () => void
  icon: React.ReactNode
  label: string
  badge?: number
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`relative inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium transition ${
        active
          ? 'text-violet-700 dark:text-violet-300'
          : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100'
      }`}
    >
      {icon}
      {label}
      {badge != null && badge > 0 && (
        <span className="ml-0.5 rounded-full bg-violet-100 px-1.5 py-px text-[10px] font-semibold text-violet-700 dark:bg-violet-900/40 dark:text-violet-300">
          {badge}
        </span>
      )}
      {active && (
        <span className="absolute inset-x-2 -bottom-px h-0.5 rounded bg-violet-600 dark:bg-violet-400" />
      )}
    </button>
  )
}

const SUGGESTIONS = [
  'Summarize my draft so far',
  "What's my thesis, and is it specific enough?",
  'Where does my argument feel weakest?',
  'What would make my opening stronger?',
]

/** Quiz mode: coaching prompts that fit a timed answer. Both lists ask for
 *  feedback on the student's own text, never for sentences to paste in — the
 *  assistant is coaching-only (server/routes/chat.ts) and would refuse those. */
const QUIZ_SUGGESTIONS = [
  'What is this question actually asking?',
  'Can you define a term I should double-check?',
  'Is my answer missing anything obvious?',
]

/** Clarify only: questions about the task and its terms, never feedback on
 *  the student's text (the assistant is not shown it at this level). */
const CLARIFY_SUGGESTIONS = [
  'What is this assignment actually asking?',
  'Can you explain a term from the assignment?',
  'Which course topic does this relate to?',
]
const QUIZ_CLARIFY_SUGGESTIONS = [
  'What is this question actually asking?',
  'Can you define a term I should double-check?',
  'Which lecture topic does this question relate to?',
]

/** The level in plain words, for students. */
const LEVEL_NAME = { clarify: 'Clarify only', coach: 'Coach' } as const
const levelHelp = (level: AiLevel, quiz: boolean) =>
  level === 'clarify'
    ? `Your instructor set Ask AI to clarify only: it explains what ${quiz ? 'the questions ask' : 'the assignment asks'} and what terms mean. It is not shown your ${quiz ? 'answers' : 'draft'}.`
    : `Ask AI reads your ${quiz ? 'answers' : 'draft'} and gives feedback. It won't write ${quiz ? 'them' : 'it'} for you.`

/** Insert an AI answer into the document, tagged so it records as Internal
 *  AI. False when nothing changed (no editor, too long, or the quiz template
 *  refused it because the selection covers a question). */
export function insertAiAnswer(editor: Editor | null, text: string): boolean {
  // Short answers only (src/editor/aiInsert.ts explains the limit).
  if (!editor || editor.isDestroyed || !editor.isEditable || !canInsertAiAnswer(text)) return false
  const { state, view } = editor
  const from = state.selection.from
  const before = state.doc
  view.dispatch(aiInsertTransaction(state, text))
  // A filterTransaction veto (LockedTemplate) leaves the document as it was.
  if (view.state.doc === before) return false
  editor.commands.focus()
  // Fresh-ink flash: the inserted text glows in the Internal-AI yellow and
  // settles — the student sees exactly what just became part of the record.
  requestAnimationFrame(() => {
    try {
      const start = view.coordsAtPos(from)
      const end = view.coordsAtPos(Math.min(from + text.length, view.state.doc.content.size))
      const flash = document.createElement('div')
      flash.className = 'ink-flash-ai'
      Object.assign(flash.style, {
        position: 'fixed',
        left: `${Math.min(start.left, end.left) - 2}px`,
        top: `${start.top - 1}px`,
        width: `${Math.max(end.right - start.left, 60) + 4}px`,
        height: `${Math.max(end.bottom - start.top, 18) + 2}px`,
        pointerEvents: 'none',
        zIndex: '60',
      })
      document.body.appendChild(flash)
      setTimeout(() => flash.remove(), 1500)
    } catch {
      /* coords unavailable (e.g. position scrolled out) — skip the flash */
    }
  })
  return true
}

/** Where a question goes, as the data notice says it (src/lib/dataNotice.ts). */
export const ASK_AI_SENDS = {
  coach: 'To answer, your question, the conversation and your current draft are sent to an outside AI model through OpenRouter.',
  clarify: 'To answer, your question and the conversation are sent to an outside AI model through OpenRouter. Your draft is not sent.',
} as const

/** Why the panel cannot take questions right now, in calm words; null when it can. */
function unavailableNotice(status: AskAiStatus | null, errorCode: string | null): string | null {
  if (status?.enabled === false || errorCode === 'ai_disabled') {
    return 'Ask AI is turned off for this assignment. You can keep writing.'
  }
  if (status?.available === false || errorCode === 'ai_not_configured') {
    return 'Ask AI isn’t available right now. You can keep writing.'
  }
  return null
}

function AskTab({ editor, sessionId, neutralLabel = false, aiLevel }: { editor: Editor | null; sessionId: string | null; neutralLabel?: boolean; aiLevel?: AiLevel }) {
  // neutralLabel (quiz mode): the intro keeps AI-chat transparency — students
  // SHOULD know the conversation is saved — but drops the provenance-marking
  // language ("insertions are marked"), which reveals the recording mechanics
  // a blind exercise withholds.
  // Read at send time: the level can arrive with the transcript (below).
  const clarifyNow = useRef(normalizeAiLevel(aiLevel) === 'clarify')
  const { messages, isStreaming, error, errorCode, status, send, stop } = useChat({
    // Clarify only: the server never shows the draft to the model, so the
    // browser does not send it either.
    getDocContent: () => (clarifyNow.current ? '' : editor?.getText() ?? ''),
    sessionId,
  })
  // The server's own view of this session's Ask AI (read with the transcript)
  // wins over the page's assignment list, which may have failed to load and
  // would then default to Coach wording.
  const level = normalizeAiLevel(status?.level ?? aiLevel)
  const clarify = level === 'clarify'
  clarifyNow.current = clarify
  const unavailable = unavailableNotice(status, errorCode)
  const suggestions = clarify
    ? neutralLabel ? QUIZ_CLARIFY_SUGGESTIONS : CLARIFY_SUGGESTIONS
    : neutralLabel ? QUIZ_SUGGESTIONS : SUGGESTIONS

  /** Answers inserted in this panel session, so each says so in plain text. */
  const [insertedIds, setInsertedIds] = useState<ReadonlySet<string>>(() => new Set())
  /** The answer whose Insert just did nothing (the cursor was somewhere it
   *  cannot go), so it can say so instead of claiming it was inserted. */
  const [refusedId, setRefusedId] = useState<string | null>(null)
  /** Messages hidden from the panel ("Hide"); they stay saved. */
  const [hiddenCount, setHiddenCount] = useState(0)
  const [input, setInput] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => { setHiddenCount(0) }, [sessionId])

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [messages, isStreaming])

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const text = input
    setInput('')
    // Not sent (history could not load, too long, …): give the text back so
    // nothing the student typed is lost. The reason shows beside the input.
    if (!(await send(text))) setInput((now) => now || text)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void onSubmit(e as unknown as React.FormEvent)
    }
  }

  const hidden = Math.min(hiddenCount, messages.length)
  const shown = messages.slice(hidden)
  const errorBox = error && !unavailable && (
    <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
      {error}
    </div>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between px-3 py-1.5 text-[10px] text-slate-400">
        <span
          className="rounded-full bg-violet-100 px-1.5 py-0.5 text-[11px] font-medium text-violet-700 dark:bg-violet-900/40 dark:text-violet-300"
          title={levelHelp(level, neutralLabel)}
        >
          {/* No model name: the provider is a server setting and changes. */}
          AI assistant · {LEVEL_NAME[level]}
        </span>
        {shown.length > 0 && !isStreaming && (
          // Hides the messages in this panel only. Nothing is deleted: the
          // transcript stays saved and the assistant still reads the last few.
          <button
            type="button"
            title={neutralLabel
              ? 'Hide these messages from this panel. They stay saved with your submission, and the assistant still remembers the last few.'
              : 'Hide these messages from this panel. They stay saved in your writing record, your instructor can see them, and the assistant still remembers the last few.'}
            onClick={() => setHiddenCount(messages.length)}
            className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            Hide messages
          </button>
        )}
      </div>

      <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-2">
        {hidden > 0 && (
          <p className="mb-2 text-[11px] text-slate-500 dark:text-slate-400">
            {hidden} earlier message{hidden === 1 ? '' : 's'} hidden here. {neutralLabel ? 'They are still saved with your submission.' : 'They are still saved in your writing record.'}{' '}
            <button type="button" onClick={() => setHiddenCount(0)} className="font-medium text-violet-700 underline-offset-2 hover:underline dark:text-violet-300">
              Show them
            </button>
          </p>
        )}
        {shown.length === 0 ? (
          <div className="space-y-3">
            {unavailable ? (
              <p role="status" className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
                {unavailable}
              </p>
            ) : (
            <div className="rounded-md border border-violet-200 bg-violet-50 p-3 text-xs text-slate-600 dark:border-violet-900/40 dark:bg-violet-900/10 dark:text-slate-300">
              {clarify ? (
                <>
                  <strong className="text-violet-700 dark:text-violet-300">Clarify only.</strong>{' '}
                  {neutralLabel
                    ? 'Ask me what a question is asking or what a term means. For this quiz I am not shown your answers, and I don’t give feedback on them or write them.'
                    : 'Your instructor set Ask AI to clarify only for this assignment. Ask me what the assignment is asking or what a term means. I am not shown your draft, and I don’t give feedback on it or write it.'}{' '}
                  {neutralLabel
                    ? 'This conversation is saved with your submission and visible to your instructor.'
                    : 'This conversation is part of your writing record — your instructor can see it, and anything you insert from here is marked as coming from the assistant.'}
                  {/* Said here too: a student may have read a data notice
                      without the Ask AI section (a server that had no AI
                      provider then). The quiz says it on its own notice. */}
                  {!neutralLabel && ` ${ASK_AI_SENDS.clarify}`}
                </>
              ) : neutralLabel ? (
                <>
                  <strong className="text-violet-700 dark:text-violet-300">I can see your answers so far.</strong>{' '}
                  Ask me what a question is asking, or whether your reasoning holds together — I won't write
                  answers for you. This conversation is saved with your submission and visible to your instructor.
                </>
              ) : (
                <>
                  <strong className="text-violet-700 dark:text-violet-300">Context-aware:</strong>{' '}
                  I can read your draft. Ask me about your thesis, argument structure, or any specific
                  passage. I won't write paragraphs for you — I'll coach.{' '}
                  This conversation is part of your writing record — your instructor can see it, and anything you insert from here is marked as coming from the assistant.{' '}
                  {ASK_AI_SENDS.coach}
                </>
              )}
            </div>
            )}
            {!unavailable && hidden === 0 && (
              <div className="space-y-1.5">
                {suggestions.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => void send(s)}
                    className="w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-left text-xs text-slate-700 transition hover:border-violet-300 hover:bg-violet-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-violet-800 dark:hover:bg-violet-900/20"
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
            {errorBox}
          </div>
        ) : (
          <div className="space-y-3">
            {shown.map((m, i) => {
              const idx = hidden + i
              const last = idx === messages.length - 1
              return (
                <Message
                  key={m.id}
                  role={m.role}
                  content={m.content}
                  streaming={isStreaming && last}
                  neutralLabel={neutralLabel}
                  latest={last}
                  inserted={insertedIds.has(m.id)}
                  notInserted={refusedId === m.id}
                  onInsert={m.role === 'assistant' && !isStreaming ? (text) => {
                    if (insertAiAnswer(editor, text)) {
                      setRefusedId(null)
                      setInsertedIds((prev) => new Set(prev).add(m.id))
                    } else {
                      setRefusedId(m.id)
                    }
                  } : undefined}
                />
              )
            })}
            {unavailable && (
              <p role="status" className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
                {unavailable}
              </p>
            )}
            {errorBox}
          </div>
        )}
      </div>

      <form onSubmit={onSubmit} className="border-t border-slate-200 p-2.5 dark:border-slate-800">
        <div className="flex items-end gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 focus-within:border-violet-400 focus-within:ring-2 focus-within:ring-violet-100 dark:border-slate-700 dark:bg-slate-800 dark:focus-within:border-violet-600 dark:focus-within:ring-violet-900/30">
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(e) => {
              setInput(e.target.value)
              const el = e.currentTarget
              el.style.height = 'auto'
              el.style.height = `${Math.min(el.scrollHeight, 160)}px`
            }}
            onKeyDown={onKeyDown}
            placeholder={unavailable ? 'Ask AI is not available' : isStreaming ? 'Streaming…' : clarify ? 'Ask about the question or a term…' : 'Ask about your draft…'}
            aria-label="Message to the AI assistant"
            disabled={isStreaming || !!unavailable}
            className="flex-1 resize-none bg-transparent py-1 text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none disabled:opacity-60 dark:text-slate-100"
          />
          {isStreaming ? (
            <button
              type="button"
              onClick={stop}
              title="Stop generating"
              aria-label="Stop generating"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-slate-200 text-slate-700 hover:bg-slate-300 dark:bg-slate-700 dark:text-slate-200 dark:hover:bg-slate-600"
            >
              <Square size={13} />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim() || !!unavailable}
              title="Send (Enter)"
              aria-label="Send message"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-violet-600 text-white transition hover:bg-violet-700 disabled:opacity-40"
            >
              <Send size={13} />
            </button>
          )}
        </div>
        <p className="mt-1.5 px-1 text-[11px] text-slate-500 dark:text-slate-400">
          Enter to send · Shift+Enter for newline
        </p>
      </form>
    </div>
  )
}

export function Message({
  role,
  content,
  streaming,
  onInsert,
  neutralLabel = false,
  latest = false,
  inserted = false,
  notInserted = false,
}: {
  role: 'user' | 'assistant'
  content: string
  streaming: boolean
  onInsert?: (text: string) => void
  neutralLabel?: boolean
  /** The newest message: the only one that explains why a long answer has
   *  no Insert button (once, not under every answer). */
  latest?: boolean
  /** This answer was inserted into the document from here. */
  inserted?: boolean
  /** The last Insert of this answer changed nothing (the cursor was on a
   *  part of the page that cannot be edited). */
  notInserted?: boolean
}) {
  if (role === 'user') {
    return (
      <div className="ml-6 rounded-lg bg-violet-600 px-3 py-2 text-sm text-white shadow-sm">
        <p className="whitespace-pre-wrap break-words">{content}</p>
      </div>
    )
  }
  return (
    <div className="group mr-6 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
      <p className="whitespace-pre-wrap break-words">
        {content || (streaming ? '…' : '')}
        {streaming && content && (
          <span className="ml-0.5 inline-block h-3 w-1.5 animate-pulse bg-slate-400 align-baseline" />
        )}
      </p>
      {onInsert && content.trim() && (canInsertAiAnswer(content) ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          <button
            type="button"
            onClick={() => onInsert(content)}
            title={neutralLabel
              ? 'Insert this answer at your cursor'
              : 'Insert this answer at your cursor. It is recorded as text from the AI assistant in your writing record, and your instructor sees it that way.'}
            className="inline-flex items-center gap-1 rounded-md border border-violet-200 bg-white px-2 py-1 text-xs font-medium text-violet-700 transition hover:bg-violet-50 dark:border-violet-800 dark:bg-slate-900 dark:text-violet-300 dark:hover:bg-violet-900/20"
          >
            <Sparkles size={11} aria-hidden />
            {neutralLabel ? 'Insert at cursor' : 'Insert as AI text'}
          </button>
          {notInserted && !inserted && (
            <span role="status" className="text-xs text-slate-600 dark:text-slate-300">
              Nothing was inserted. Move your cursor to where you are writing, then try again.
            </span>
          )}
          {inserted && (
            <span role="status" className="inline-flex items-center gap-1 text-xs text-violet-700 dark:text-violet-300">
              <Check size={11} aria-hidden />
              {neutralLabel ? 'Inserted' : 'Inserted \u2014 marked as AI text in your writing record'}
            </span>
          )}
        </div>
      ) : latest && !streaming ? (
        <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
          {neutralLabel
            ? `Only short answers (up to ${AI_INSERT_MAX_WORDS} words) can be inserted. Write your answer in your own words.`
            : askAiCopyHint(AI_INSERT_MAX_WORDS)}
        </p>
      ) : null)}
    </div>
  )
}

const TYPE_ICON: Record<SourceType, React.ReactNode> = {
  url: <Link2 size={13} />,
  book: <Book size={13} />,
  paper: <FileText size={13} />,
  ai_assistant: <Sparkles size={13} />,
  conversation: <MessageCircle size={13} />,
  personal_notes: <StickyNote size={13} />,
  self_work: <User size={13} />,
  other: <HelpCircle size={13} />,
}

const TYPE_LABEL: Record<SourceType, string> = {
  url: 'Link',
  book: 'Book',
  paper: 'Paper',
  ai_assistant: 'AI assistant',
  conversation: 'Conversation',
  personal_notes: 'My notes',
  self_work: 'My prior work',
  other: 'Other',
}

function SourcesTab({
  sources,
  recentPastes,
  attributedTs,
  onAttributePaste,
  onAddManual,
  onDelete,
}: {
  sources: Source[]
  recentPastes: PendingPaste[]
  attributedTs: number[]
  onAttributePaste?: (p: PendingPaste) => void
  onAddManual?: () => void
  onDelete?: (sourceId: string) => void
  /** Blind quiz mode: Ask AI only — the Sources tab (a monitoring tell) is not rendered. */
  askOnly?: boolean
}) {
  const unattributed = recentPastes.filter(
    (p) => !attributedTs.some((ts) => Math.abs(ts - p.ts) < 150),
  )
  const pendingBlock =
    unattributed.length > 0 && onAttributePaste ? (
      <div className="border-b border-amber-200/70 bg-amber-50/60 px-3 py-2 dark:border-amber-900/40 dark:bg-amber-900/10">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-300">
          Pastes without a source
        </p>
        <ul className="mt-1 space-y-1">
          {unattributed.map((p) => (
            <li key={p.ts} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="truncate text-slate-600 dark:text-slate-300" title={p.text.slice(0, 200)}>
                “{p.text.slice(0, 42)}…” · {p.textLength.toLocaleString()} ch
              </span>
              <button
                type="button"
                onClick={() => onAttributePaste(p)}
                className="shrink-0 rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[10.5px] font-medium text-amber-700 hover:bg-amber-100 dark:border-amber-800 dark:bg-slate-900 dark:text-amber-300"
              >
                Attribute
              </button>
            </li>
          ))}
        </ul>
      </div>
    ) : null

  if (sources.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {pendingBlock}
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10 text-center">
        <BookMarked size={28} className="text-slate-300 dark:text-slate-600" />
        <h3 className="mt-3 text-sm font-medium text-slate-700 dark:text-slate-200">
          No sources yet
        </h3>
        <p className="mt-1.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          When you paste text into your draft, you'll have the option to attribute where it came from.
          Books, papers, URLs, your own notes — anything counts.
        </p>
        {onAddManual && (
          <button
            type="button"
            onClick={onAddManual}
            className="mt-4 inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:border-violet-300 hover:bg-violet-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-violet-800 dark:hover:bg-violet-900/20"
          >
            <Plus size={12} />
            Add source manually
          </button>
        )}
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {pendingBlock}
      {onAddManual && (
        <div className="border-b border-slate-200 px-3 py-2 dark:border-slate-800">
          <button
            type="button"
            onClick={onAddManual}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-600 transition hover:border-violet-300 hover:bg-violet-50 hover:text-violet-700 dark:border-slate-700 dark:text-slate-300 dark:hover:border-violet-800 dark:hover:bg-violet-900/20"
          >
            <Plus size={12} />
            Add source manually
          </button>
        </div>
      )}
      <ul className="flex-1 overflow-y-auto px-3 py-2">
        {sources.map((s) => (
          <li
            key={s.id}
            className="group mb-1.5 rounded-md border border-slate-200 bg-white px-3 py-2 transition hover:border-slate-300 dark:border-slate-800 dark:bg-slate-800/60"
          >
            <div className="flex items-start gap-2">
              <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300">
                {TYPE_ICON[s.sourceType] ?? <HelpCircle size={13} />}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[10px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  {TYPE_LABEL[s.sourceType] ?? s.sourceType}
                </p>
                {s.title ? (
                  <p className="mt-0.5 truncate text-xs font-medium text-slate-800 dark:text-slate-100">
                    {s.title}
                  </p>
                ) : (
                  <p className="mt-0.5 truncate text-xs italic text-slate-500 dark:text-slate-400">
                    {s.url || s.locator || s.note || '(untitled)'}
                  </p>
                )}
                {(s.url || s.locator) && (
                  <p className="mt-0.5 truncate text-[11px] text-slate-500 dark:text-slate-400">
                    {s.url || s.locator}
                  </p>
                )}
                {s.authors && (
                  <p className="mt-0.5 truncate text-[11px] text-slate-500 dark:text-slate-400">
                    {s.authors}
                  </p>
                )}
              </div>
              {onDelete && (
                <button
                  type="button"
                  onClick={() => onDelete(s.id)}
                  title="Remove"
                  aria-label={`Remove source: ${s.title || s.url || s.locator || TYPE_LABEL[s.sourceType] || 'untitled'}`}
                  className="rounded p-1 text-slate-400 opacity-0 transition hover:bg-red-100 hover:text-red-600 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 dark:hover:bg-red-900/40 [@media(hover:none)]:opacity-100"
                >
                  <Trash2 size={11} aria-hidden />
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
