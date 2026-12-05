/**
 * Icon set: Phosphor (https://phosphoricons.com — MIT), one consistent
 * family with real weights, replacing the generic Lucide glyphs. Every icon
 * the app uses is aliased here under the name the code already used, so a
 * swap is one import line per file and the mapping is reviewable in one
 * place. Props are compatible: `size`, `className`, `aria-*`. The default
 * weight is set once in App.tsx via IconContext.
 */
import {
  Warning, ArrowLeft, ChartBar, BookBookmark, CalendarDots, Check, CheckCircle, CaretDown, CaretRight, CaretLeft, CaretUp,
  CaretDoubleLeft, CaretDoubleRight, CircleDashed, FilmSlate, Clipboard, ClipboardText, Clock, CloudSlash, Copy, DownloadSimple,
  Eye, Files, FileText, Gauge, DotsSixVertical, Hash, Link, CircleNotch, ChatCircle, Plus, ArrowsClockwise, ArrowCounterClockwise,
  Scales, Scissors, ShieldCheck, SlidersHorizontal, Sparkle, Trash, User, Users, X, Lock, PencilLine, Play, Pause, SkipBack,
  SkipForward, Flag, TextB, TextItalic, TextUnderline, TextStrikethrough, Code, CodeBlock, TextHOne, TextHTwo, TextHThree,
  ListBullets, ListNumbers, ListChecks, Quotes, Minus, ArrowUUpLeft, ArrowUUpRight, Table, Image, TextAlignLeft, TextAlignCenter,
  TextAlignRight, TextAlignJustify, Highlighter, TextSuperscript, TextSubscript, ClockCounterClockwise, PencilSimple, Cursor, Book,
  Note, Question, Stack, Moon, Sun, SidebarSimple, PaperPlaneRight, GraduationCap, LockKey, ArrowSquareOut, Square,
  type Icon,
} from '@phosphor-icons/react'

export type LucideIcon = Icon
export { IconContext } from '@phosphor-icons/react'

export const AlertTriangle = Warning
export { ArrowLeft }
export const BarChart3 = ChartBar
export const BookMarked = BookBookmark
export const CalendarClock = CalendarDots
export { Check }
export const CheckCircle2 = CheckCircle
export const ChevronDown = CaretDown
export const ChevronRight = CaretRight
export const ChevronLeft = CaretLeft
export const ChevronUp = CaretUp
export const ChevronsLeft = CaretDoubleLeft
export const ChevronsRight = CaretDoubleRight
export { CircleDashed }
export const Clapperboard = FilmSlate
export { Clipboard }
export const ClipboardList = ClipboardText
export { Clock }
export const CloudOff = CloudSlash
export { Copy }
export const Download = DownloadSimple
export { Eye }
export const FileStack = Files
export { FileText, Gauge }
export const GripVertical = DotsSixVertical
export { Hash }
export const Link2 = Link
export { Link }
export const Loader2 = CircleNotch
export const MessageCircle = ChatCircle
export { Plus }
export const RefreshCw = ArrowsClockwise
export const RotateCcw = ArrowCounterClockwise
export const Scale = Scales
export { Scissors }
export const Shield = ShieldCheck
export { SlidersHorizontal }
export const Sparkles = Sparkle
export const Trash2 = Trash
export { User, Users, X, Lock }
export const PenLine = PencilLine
export { Play, Pause, SkipBack, SkipForward, Flag }
export const Bold = TextB
export const Italic = TextItalic
export const Underline = TextUnderline
export const Strikethrough = TextStrikethrough
export { Code }
export const Code2 = CodeBlock
export const Heading1 = TextHOne
export const Heading2 = TextHTwo
export const Heading3 = TextHThree
export const List = ListBullets
export const ListOrdered = ListNumbers
export const ListTodo = ListChecks
export const Quote = Quotes
export { Minus }
export const Undo2 = ArrowUUpLeft
export const Redo2 = ArrowUUpRight
export { Table, Image }
export const AlignLeft = TextAlignLeft
export const AlignCenter = TextAlignCenter
export const AlignRight = TextAlignRight
export const AlignJustify = TextAlignJustify
export { Highlighter }
export const Superscript = TextSuperscript
export const Subscript = TextSubscript
export const History = ClockCounterClockwise
export const Pencil = PencilSimple
export const MousePointer = Cursor
export { Book }
export const StickyNote = Note
export const HelpCircle = Question
export const Layers = Stack
export { Moon, Sun }
export const PanelLeftClose = SidebarSimple
export const PanelLeft = SidebarSimple
export const PanelRightClose = SidebarSimple
export const Send = PaperPlaneRight
export { GraduationCap }
export const LockKeyhole = LockKey
export const ExternalLink = ArrowSquareOut
export { Square }
