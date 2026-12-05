import { useRef } from 'react'
import type { Editor } from '@tiptap/react'
import {
  Bold,
  Italic,
  Underline as UnderlineIcon,
  Strikethrough,
  Code,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListOrdered,
  ListTodo,
  Quote,
  Minus,
  Undo2,
  Redo2,
  Link as LinkIcon,
  Table as TableIcon,
  Image as ImageIcon,
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignJustify,
  Highlighter,
  Superscript as SupIcon,
  Subscript as SubIcon,
  Code2,
} from '../ui/icons'
import { insertImageFiles } from './extensions/PasteCapture'

type Props = { editor: Editor | null }

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)

/** "mod+shift+Z" -> what this platform's keyboard says (⇧⌘Z or Ctrl+Shift+Z),
 *  and the aria-keyshortcuts value (Meta+Shift+Z / Control+Shift+Z). */
export function shortcutText(shortcut: string, mac = IS_MAC): { shown: string; aria: string } {
  const keys = shortcut.split('+')
  const key = keys[keys.length - 1]
  const shift = keys.includes('shift')
  return mac
    ? { shown: `${shift ? '⇧' : ''}⌘${key}`, aria: `Meta+${shift ? 'Shift+' : ''}${key}` }
    : { shown: `Ctrl+${shift ? 'Shift+' : ''}${key}`, aria: `Control+${shift ? 'Shift+' : ''}${key}` }
}

/**
 * An icon-only toolbar button. `label` is required, so no button can ship
 * without an accessible name again (they had a tooltip `title` only, which
 * screen readers do not reliably announce). Formatting toggles say whether
 * they are on with aria-pressed; actions (undo, insert table) have no state.
 */
export function ToolButton({ label, shortcut, pressed, onClick, icon }: {
  label: string
  shortcut?: string
  pressed?: boolean
  onClick: () => void
  icon: React.ReactNode
}) {
  const keys = shortcut ? shortcutText(shortcut) : null
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed === undefined ? undefined : pressed}
      aria-keyshortcuts={keys?.aria}
      title={keys ? `${label} (${keys.shown})` : label}
      onClick={onClick}
      className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-slate-600 transition hover:bg-slate-200/80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-500 dark:text-slate-300 dark:hover:bg-slate-700 ${
        pressed ? 'bg-slate-200 text-slate-900 dark:bg-slate-700 dark:text-white' : ''
      }`}
    >
      <span aria-hidden className="inline-flex">{icon}</span>
    </button>
  )
}

export function Toolbar({ editor }: Props) {
  const fileInput = useRef<HTMLInputElement>(null)
  if (!editor) return null

  const divider = (
    <span className="mx-1 h-5 w-px shrink-0 bg-slate-200 dark:bg-slate-700" aria-hidden />
  )

  const addLink = () => {
    const prev = editor.getAttributes('link').href as string | undefined
    const url = window.prompt('URL', prev ?? 'https://')
    if (url === null) return
    if (url === '') {
      editor.chain().focus().extendMarkRange('link').unsetLink().run()
      return
    }
    editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run()
  }

  const insertTable = () => {
    editor
      .chain()
      .focus()
      .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
      .run()
  }

  const onPickImages = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (files?.length) {
      editor.commands.focus()
      void insertImageFiles(editor.view, files)
    }
    e.target.value = '' // allow re-picking the same file
  }

  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      // Phones: one row that scrolls sideways. Wrapped, the ~30 buttons took
      // four rows of a 375px screen before the first line of writing.
      className="sticky top-0 z-20 flex shrink-0 flex-nowrap items-center gap-0.5 overflow-x-auto border-b border-slate-200 bg-white/95 px-3 py-1.5 backdrop-blur [scrollbar-width:thin] dark:border-slate-700 dark:bg-slate-900/95 md:flex-wrap md:overflow-x-visible"
    >
      <ToolButton label="Undo" shortcut="mod+Z" onClick={() => editor.chain().focus().undo().run()} icon={<Undo2 size={16} />} />
      <ToolButton label="Redo" shortcut="mod+shift+Z" onClick={() => editor.chain().focus().redo().run()} icon={<Redo2 size={16} />} />

      {divider}

      <select
        aria-label="Block type"
        name="block-type"
        className="h-8 shrink-0 rounded-md border border-slate-200 bg-white px-2 text-sm text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
        value={
          editor.isActive('heading', { level: 1 })
            ? 'h1'
            : editor.isActive('heading', { level: 2 })
              ? 'h2'
              : editor.isActive('heading', { level: 3 })
                ? 'h3'
                : editor.isActive('heading', { level: 4 })
                  ? 'h4'
                  : 'p'
        }
        onChange={(e) => {
          const v = e.target.value
          if (v === 'p') editor.chain().focus().setParagraph().run()
          else {
            const level = Number(v.slice(1)) as 1 | 2 | 3 | 4
            editor.chain().focus().toggleHeading({ level }).run()
          }
        }}
      >
        <option value="p">Body</option>
        <option value="h1">Heading 1</option>
        <option value="h2">Heading 2</option>
        <option value="h3">Heading 3</option>
        <option value="h4">Heading 4</option>
      </select>

      {divider}

      <ToolButton label="Bold" shortcut="mod+B" pressed={editor.isActive('bold')} onClick={() => editor.chain().focus().toggleBold().run()} icon={<Bold size={16} />} />
      <ToolButton label="Italic" shortcut="mod+I" pressed={editor.isActive('italic')} onClick={() => editor.chain().focus().toggleItalic().run()} icon={<Italic size={16} />} />
      <ToolButton label="Underline" shortcut="mod+U" pressed={editor.isActive('underline')} onClick={() => editor.chain().focus().toggleUnderline().run()} icon={<UnderlineIcon size={16} />} />
      <ToolButton label="Strikethrough" pressed={editor.isActive('strike')} onClick={() => editor.chain().focus().toggleStrike().run()} icon={<Strikethrough size={16} />} />
      <ToolButton label="Inline code" pressed={editor.isActive('code')} onClick={() => editor.chain().focus().toggleCode().run()} icon={<Code size={16} />} />
      <ToolButton label="Highlight" pressed={editor.isActive('highlight')} onClick={() => editor.chain().focus().toggleHighlight().run()} icon={<Highlighter size={16} />} />

      {divider}

      <ToolButton label="Heading 1" pressed={editor.isActive('heading', { level: 1 })} onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()} icon={<Heading1 size={16} />} />
      <ToolButton label="Heading 2" pressed={editor.isActive('heading', { level: 2 })} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()} icon={<Heading2 size={16} />} />
      <ToolButton label="Heading 3" pressed={editor.isActive('heading', { level: 3 })} onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()} icon={<Heading3 size={16} />} />

      {divider}

      <ToolButton label="Bullet list" pressed={editor.isActive('bulletList')} onClick={() => editor.chain().focus().toggleBulletList().run()} icon={<List size={16} />} />
      <ToolButton label="Numbered list" pressed={editor.isActive('orderedList')} onClick={() => editor.chain().focus().toggleOrderedList().run()} icon={<ListOrdered size={16} />} />
      <ToolButton label="Task list" pressed={editor.isActive('taskList')} onClick={() => editor.chain().focus().toggleTaskList().run()} icon={<ListTodo size={16} />} />
      <ToolButton label="Blockquote" pressed={editor.isActive('blockquote')} onClick={() => editor.chain().focus().toggleBlockquote().run()} icon={<Quote size={16} />} />
      <ToolButton label="Code block" pressed={editor.isActive('codeBlock')} onClick={() => editor.chain().focus().toggleCodeBlock().run()} icon={<Code2 size={16} />} />
      <ToolButton label="Horizontal rule" onClick={() => editor.chain().focus().setHorizontalRule().run()} icon={<Minus size={16} />} />

      {divider}

      <ToolButton label="Align left" pressed={editor.isActive({ textAlign: 'left' })} onClick={() => editor.chain().focus().setTextAlign('left').run()} icon={<AlignLeft size={16} />} />
      <ToolButton label="Align center" pressed={editor.isActive({ textAlign: 'center' })} onClick={() => editor.chain().focus().setTextAlign('center').run()} icon={<AlignCenter size={16} />} />
      <ToolButton label="Align right" pressed={editor.isActive({ textAlign: 'right' })} onClick={() => editor.chain().focus().setTextAlign('right').run()} icon={<AlignRight size={16} />} />
      <ToolButton label="Justify" pressed={editor.isActive({ textAlign: 'justify' })} onClick={() => editor.chain().focus().setTextAlign('justify').run()} icon={<AlignJustify size={16} />} />

      {divider}

      <ToolButton label="Superscript" pressed={editor.isActive('superscript')} onClick={() => editor.chain().focus().toggleSuperscript().run()} icon={<SupIcon size={16} />} />
      <ToolButton label="Subscript" pressed={editor.isActive('subscript')} onClick={() => editor.chain().focus().toggleSubscript().run()} icon={<SubIcon size={16} />} />

      {divider}

      <ToolButton label="Insert link" shortcut="mod+K" pressed={editor.isActive('link')} onClick={addLink} icon={<LinkIcon size={16} />} />
      <ToolButton label="Insert table" onClick={insertTable} icon={<TableIcon size={16} />} />
      <ToolButton label="Insert image" onClick={() => fileInput.current?.click()} icon={<ImageIcon size={16} />} />
      <input
        ref={fileInput}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={onPickImages}
      />
    </div>
  )
}
