/**
 * DraftTrace's own color themes, light and dark. They replace the editor's default theme
 * set, so the theme picker offers exactly these two (the default set also carried theme
 * names we cannot show).
 *
 * The workbench follows the main app's visual language: slate neutrals on white (light) or
 * slate-950/900 (dark), hairline slate borders, and a single accent (indigo) used only for
 * focus, selection and the primary action. Syntax colours are the one place colour carries
 * data, so they get a small, distinct, readable set; chrome stays neutral.
 * Values are Tailwind's palette (slate, indigo, violet, emerald, amber, sky, cyan, rose).
 */
import { registerExtension, type RegisterLocalExtensionResult } from '@codingame/monaco-vscode-api/extensions'

export const THEME_IDS = { light: 'DraftTrace Light', dark: 'DraftTrace Dark' } as const

const slate = { 50: '#f8fafc', 100: '#f1f5f9', 200: '#e2e8f0', 300: '#cbd5e1', 400: '#94a3b8', 500: '#64748b', 600: '#475569', 700: '#334155', 800: '#1e293b', 900: '#0f172a', 950: '#020617' }
const indigo = { 50: '#eef2ff', 100: '#e0e7ff', 200: '#c7d2fe', 300: '#a5b4fc', 400: '#818cf8', 500: '#6366f1', 600: '#4f46e5', 700: '#4338ca', 900: '#312e81' }

interface Palette {
  type: 'light' | 'dark'
  bg: string; surface: string; sunken: string; raised: string
  border: string; borderStrong: string
  fg: string; fgStrong: string; muted: string; faint: string
  accent: string; accentHover: string; accentFg: string; accentSoft: string; accentText: string
  selection: string; selectionInactive: string; wordHighlight: string; findMatch: string; findMatchOther: string
  lineHighlight: string; hover: string; active: string
  error: string; warning: string; info: string; success: string
  ansi: Record<string, string>
  tokens: Record<'keyword' | 'string' | 'number' | 'comment' | 'function' | 'type' | 'builtin' | 'decorator' | 'self' | 'parameter' | 'operator' | 'punctuation' | 'escape' | 'regexp' | 'property', string>
  brackets: [string, string, string]
}

const light: Palette = {
  type: 'light',
  bg: '#ffffff', surface: slate[50], sunken: slate[100], raised: '#ffffff',
  border: slate[200], borderStrong: slate[300],
  fg: slate[800], fgStrong: slate[900], muted: slate[500], faint: slate[400],
  accent: indigo[600], accentHover: indigo[700], accentFg: '#ffffff', accentSoft: indigo[50], accentText: indigo[700],
  selection: '#c7d2fe99', selectionInactive: '#e0e7ff99', wordHighlight: '#e2e8f0', findMatch: '#fde68a', findMatchOther: '#fef3c7',
  lineHighlight: slate[50], hover: '#0f172a0a', active: '#4f46e514',
  error: '#e11d48', warning: '#d97706', info: indigo[600], success: '#059669',
  ansi: {
    black: slate[900], red: '#be123c', green: '#047857', yellow: '#b45309', blue: indigo[600], magenta: '#7c3aed', cyan: '#0e7490', white: slate[500],
    brightBlack: slate[500], brightRed: '#e11d48', brightGreen: '#059669', brightYellow: '#d97706', brightBlue: indigo[500], brightMagenta: '#8b5cf6', brightCyan: '#0891b2', brightWhite: slate[400],
  },
  tokens: {
    keyword: '#6d28d9', string: '#047857', number: '#b45309', comment: slate[500], function: indigo[700], type: '#0369a1',
    builtin: '#0e7490', decorator: '#be185d', self: '#7c3aed', parameter: slate[700], operator: slate[600], punctuation: slate[600],
    escape: '#b45309', regexp: '#be123c', property: slate[800],
  },
  brackets: [indigo[600], '#7c3aed', '#0e7490'],
}

const dark: Palette = {
  type: 'dark',
  bg: slate[900], surface: '#0b1222', sunken: slate[950], raised: slate[800],
  border: slate[800], borderStrong: slate[700],
  fg: slate[200], fgStrong: slate[100], muted: slate[400], faint: slate[600],
  accent: indigo[500], accentHover: indigo[400], accentFg: '#ffffff', accentSoft: '#312e8166', accentText: indigo[300],
  selection: '#6366f159', selectionInactive: '#6366f133', wordHighlight: '#33415580', findMatch: '#b4530999', findMatchOther: '#78350f80',
  lineHighlight: '#1e293b80', hover: '#ffffff0d', active: '#6366f126',
  error: '#fb7185', warning: '#fbbf24', info: indigo[400], success: '#34d399',
  ansi: {
    black: slate[700], red: '#fb7185', green: '#6ee7b7', yellow: '#fcd34d', blue: indigo[300], magenta: '#c4b5fd', cyan: '#67e8f9', white: slate[200],
    brightBlack: slate[500], brightRed: '#fda4af', brightGreen: '#a7f3d0', brightYellow: '#fde68a', brightBlue: indigo[200], brightMagenta: '#ddd6fe', brightCyan: '#a5f3fc', brightWhite: slate[50],
  },
  tokens: {
    keyword: '#c4b5fd', string: '#6ee7b7', number: '#fcd34d', comment: slate[400], function: indigo[300], type: '#7dd3fc',
    builtin: '#67e8f9', decorator: '#f9a8d4', self: '#a78bfa', parameter: slate[300], operator: slate[400], punctuation: slate[400],
    escape: '#fcd34d', regexp: '#fda4af', property: slate[200],
  },
  brackets: [indigo[300], '#c4b5fd', '#67e8f9'],
}

const none = '#00000000'

function colors(p: Palette): Record<string, string> {
  const c: Record<string, string> = {
    // Base
    foreground: p.fg, descriptionForeground: p.muted, disabledForeground: p.faint, errorForeground: p.error, 'icon.foreground': p.muted,
    focusBorder: p.accent, 'contrastBorder': none, 'widget.shadow': p.type === 'light' ? '#0f172a14' : '#00000066', 'widget.border': p.border,
    'selection.background': p.selection, 'textLink.foreground': p.accentText, 'textLink.activeForeground': p.accentHover,
    'textCodeBlock.background': p.sunken, 'textPreformat.foreground': p.fgStrong, 'textPreformat.background': p.sunken, 'textSeparator.foreground': p.border,
    'textBlockQuote.background': p.surface, 'textBlockQuote.border': p.border, 'sash.hoverBorder': p.accent, 'scrollbar.shadow': none,
    'scrollbarSlider.background': p.type === 'light' ? '#64748b33' : '#94a3b833', 'scrollbarSlider.hoverBackground': p.type === 'light' ? '#64748b59' : '#94a3b859', 'scrollbarSlider.activeBackground': p.type === 'light' ? '#64748b80' : '#94a3b880',
    'progressBar.background': p.accent, 'badge.background': p.accent, 'badge.foreground': p.accentFg,
    // Buttons and inputs
    'button.background': p.accent, 'button.foreground': p.accentFg, 'button.hoverBackground': p.accentHover, 'button.border': none, 'button.separator': '#ffffff66',
    'button.secondaryBackground': p.raised, 'button.secondaryForeground': p.fg, 'button.secondaryHoverBackground': p.sunken, 'button.secondaryBorder': p.border,
    'input.background': p.raised === p.bg ? p.bg : p.sunken, 'input.foreground': p.fg, 'input.border': p.border, 'input.placeholderForeground': p.faint,
    'inputOption.activeBackground': p.active, 'inputOption.activeBorder': p.accent, 'inputOption.activeForeground': p.accentText, 'inputOption.hoverBackground': p.hover,
    'inputValidation.errorBackground': p.bg, 'inputValidation.errorBorder': p.error, 'inputValidation.infoBackground': p.bg, 'inputValidation.infoBorder': p.accent,
    'inputValidation.warningBackground': p.bg, 'inputValidation.warningBorder': p.warning,
    'dropdown.background': p.raised, 'dropdown.listBackground': p.raised, 'dropdown.border': p.border, 'dropdown.foreground': p.fg,
    'checkbox.background': p.raised, 'checkbox.border': p.borderStrong, 'checkbox.foreground': p.fg, 'toolbar.hoverBackground': p.hover, 'toolbar.activeBackground': p.active,
    'keybindingLabel.background': p.sunken, 'keybindingLabel.foreground': p.muted, 'keybindingLabel.border': p.border, 'keybindingLabel.bottomBorder': p.border,
    // Lists and trees
    'list.activeSelectionBackground': p.active, 'list.activeSelectionForeground': p.fgStrong, 'list.activeSelectionIconForeground': p.fgStrong,
    'list.inactiveSelectionBackground': p.hover, 'list.inactiveSelectionForeground': p.fg, 'list.hoverBackground': p.hover, 'list.hoverForeground': p.fg,
    'list.focusBackground': p.active, 'list.focusForeground': p.fgStrong, 'list.focusOutline': none, 'list.inactiveFocusOutline': none, 'list.focusAndSelectionOutline': none,
    'list.highlightForeground': p.accentText, 'list.focusHighlightForeground': p.accentText, 'list.dropBackground': p.active, 'list.errorForeground': p.error, 'list.warningForeground': p.warning,
    'tree.indentGuidesStroke': p.border, 'tree.inactiveIndentGuidesStroke': p.border,
    // Workbench parts
    'titleBar.activeBackground': p.surface, 'titleBar.inactiveBackground': p.surface, 'titleBar.activeForeground': p.fg, 'titleBar.inactiveForeground': p.muted, 'titleBar.border': p.border,
    'activityBar.background': p.surface, 'activityBar.foreground': p.fgStrong, 'activityBar.inactiveForeground': p.faint, 'activityBar.border': p.border,
    'activityBar.activeBorder': p.accent, 'activityBar.activeBackground': none, 'activityBarBadge.background': p.accent, 'activityBarBadge.foreground': p.accentFg,
    'activityBarTop.foreground': p.fgStrong, 'activityBarTop.inactiveForeground': p.faint, 'activityBarTop.activeBorder': p.accent, 'activityBarTop.activeBackground': none,
    'modernActivityBarItem.activeBackground': p.active, 'modernActivityBarItem.activeForeground': p.accentText, 'modernActivityBarItem.hoverBackground': p.hover, 'modernActivityBarItem.hoverForeground': p.fgStrong, 'modernActivityBar.border': p.border,
    'sideBar.background': p.surface, 'sideBar.foreground': p.fg, 'sideBar.border': p.border, 'sideBar.dropBackground': p.active,
    'sideBarTitle.foreground': p.muted, 'sideBarSectionHeader.background': p.surface, 'sideBarSectionHeader.foreground': p.muted, 'sideBarSectionHeader.border': none,
    'sideBarStickyScroll.background': p.surface, 'sideBarStickyScroll.shadow': none,
    'editorGroup.border': p.border, 'editorGroupHeader.tabsBackground': p.surface, 'editorGroupHeader.tabsBorder': p.border, 'editorGroupHeader.noTabsBackground': p.bg, 'editorGroupHeader.border': p.border,
    'editorGroup.emptyBackground': p.bg, 'editorGroup.dropBackground': p.active,
    'tab.activeBackground': p.bg, 'tab.activeForeground': p.fgStrong, 'tab.activeBorder': p.bg, 'tab.activeBorderTop': p.accent, 'tab.selectedBorderTop': p.accent,
    'tab.unfocusedActiveBorderTop': p.borderStrong, 'tab.unfocusedActiveBorder': p.bg, 'tab.unfocusedActiveForeground': p.fg,
    'tab.inactiveBackground': p.surface, 'tab.inactiveForeground': p.muted, 'tab.unfocusedInactiveForeground': p.faint, 'tab.border': p.border, 'tab.hoverBackground': p.type === 'light' ? slate[100] : slate[800],
    'tab.hoverForeground': p.fg, 'tab.unfocusedHoverBackground': p.surface, 'tab.lastPinnedBorder': p.border, 'tab.dragAndDropBorder': p.accent,
    'breadcrumb.foreground': p.muted, 'breadcrumb.focusForeground': p.fg, 'breadcrumb.activeSelectionForeground': p.fgStrong, 'breadcrumb.background': p.bg,
    'panel.background': p.bg, 'panel.border': p.border, 'panelTitle.activeForeground': p.fgStrong, 'panelTitle.inactiveForeground': p.muted, 'panelTitle.activeBorder': p.accent,
    'panelTitleBadge.background': p.accent, 'panelTitleBadge.foreground': p.accentFg, 'panelSection.border': p.border, 'panelInput.border': p.border, 'panelStickyScroll.shadow': none,
    'statusBar.background': p.surface, 'statusBar.foreground': p.muted, 'statusBar.border': p.border, 'statusBar.focusBorder': p.accent,
    'statusBar.noFolderBackground': p.surface, 'statusBar.noFolderForeground': p.muted, 'statusBar.debuggingBackground': p.surface, 'statusBar.debuggingForeground': p.muted,
    'statusBarItem.hoverBackground': p.hover, 'statusBarItem.hoverForeground': p.fg, 'statusBarItem.activeBackground': p.active, 'statusBarItem.compactHoverBackground': p.hover,
    'statusBarItem.remoteBackground': p.surface, 'statusBarItem.remoteForeground': p.muted, 'statusBarItem.remoteHoverBackground': p.hover,
    'statusBarItem.prominentBackground': p.active, 'statusBarItem.prominentForeground': p.accentText, 'statusBarItem.focusBorder': p.accent,
    'statusBarItem.errorBackground': p.error, 'statusBarItem.errorForeground': '#ffffff', 'statusBarItem.warningBackground': p.warning, 'statusBarItem.warningForeground': '#ffffff',
    'menu.background': p.raised, 'menu.foreground': p.fg, 'menu.border': p.border, 'menu.selectionBackground': p.active, 'menu.selectionForeground': p.fgStrong, 'menu.separatorBackground': p.border,
    'menubar.selectionBackground': p.hover, 'menubar.selectionForeground': p.fg,
    'quickInput.background': p.raised, 'quickInput.foreground': p.fg, 'quickInputTitle.background': p.surface,
    'quickInputList.focusBackground': p.active, 'quickInputList.focusForeground': p.fgStrong, 'quickInputList.focusIconForeground': p.fgStrong,
    'pickerGroup.border': p.border, 'pickerGroup.foreground': p.accentText,
    'notifications.background': p.raised, 'notifications.foreground': p.fg, 'notifications.border': p.border, 'notificationCenterHeader.background': p.surface,
    'notificationCenterHeader.foreground': p.muted, 'notificationToast.border': p.border, 'notificationsErrorIcon.foreground': p.error,
    'notificationsWarningIcon.foreground': p.warning, 'notificationsInfoIcon.foreground': p.accent, 'notificationLink.foreground': p.accentText,
    'banner.background': p.accentSoft, 'banner.foreground': p.fg, 'banner.iconForeground': p.accent,
    // Editor
    'editor.background': p.bg, 'editor.foreground': p.fg, 'editorCursor.foreground': p.accent,
    'editorLineNumber.foreground': p.faint, 'editorLineNumber.activeForeground': p.fg, 'editorLineNumber.dimmedForeground': p.faint,
    'editor.lineHighlightBackground': p.lineHighlight, 'editor.lineHighlightBorder': none,
    'editor.selectionBackground': p.selection, 'editor.inactiveSelectionBackground': p.selectionInactive, 'editor.selectionHighlightBackground': p.wordHighlight,
    'editor.wordHighlightBackground': p.wordHighlight, 'editor.wordHighlightStrongBackground': p.wordHighlight,
    'editor.findMatchBackground': p.findMatch, 'editor.findMatchHighlightBackground': p.findMatchOther, 'editor.findRangeHighlightBackground': p.lineHighlight,
    'editor.findMatchBorder': none, 'editor.findMatchHighlightBorder': none,
    'editor.rangeHighlightBackground': p.lineHighlight, 'editor.hoverHighlightBackground': p.wordHighlight,
    'editorIndentGuide.background1': p.border, 'editorIndentGuide.activeBackground1': p.borderStrong,
    'editorWhitespace.foreground': p.borderStrong, 'editorRuler.foreground': p.border, 'editorCodeLens.foreground': p.faint,
    'editorBracketMatch.background': p.active, 'editorBracketMatch.border': none,
    'editorBracketHighlight.foreground1': p.brackets[0], 'editorBracketHighlight.foreground2': p.brackets[1], 'editorBracketHighlight.foreground3': p.brackets[2],
    'editorBracketHighlight.unexpectedBracket.foreground': p.error,
    'editorBracketPairGuide.activeBackground1': p.borderStrong, 'editorBracketPairGuide.activeBackground2': p.borderStrong, 'editorBracketPairGuide.activeBackground3': p.borderStrong,
    'editorOverviewRuler.border': none, 'editorOverviewRuler.background': p.bg, 'editorOverviewRuler.findMatchForeground': p.warning,
    'editorOverviewRuler.selectionHighlightForeground': p.borderStrong, 'editorOverviewRuler.wordHighlightForeground': p.borderStrong,
    'editorGutter.background': p.bg, 'editorGutter.foldingControlForeground': p.faint,
    'editorError.foreground': p.error, 'editorWarning.foreground': p.warning, 'editorInfo.foreground': p.info,
    'editorWidget.background': p.raised, 'editorWidget.foreground': p.fg, 'editorWidget.border': p.border, 'editorWidget.resizeBorder': p.accent,
    'editorSuggestWidget.background': p.raised, 'editorSuggestWidget.border': p.border, 'editorSuggestWidget.foreground': p.fg,
    'editorSuggestWidget.selectedBackground': p.active, 'editorSuggestWidget.selectedForeground': p.fgStrong, 'editorSuggestWidget.highlightForeground': p.accentText,
    'editorSuggestWidget.focusHighlightForeground': p.accentText, 'editorSuggestWidgetStatus.foreground': p.muted,
    'editorHoverWidget.background': p.raised, 'editorHoverWidget.border': p.border, 'editorHoverWidget.foreground': p.fg, 'editorHoverWidget.statusBarBackground': p.surface,
    'editorStickyScroll.background': p.bg, 'editorStickyScroll.border': p.border, 'editorStickyScroll.shadow': none, 'editorStickyScrollHover.background': p.lineHighlight,
    'editorLink.activeForeground': p.accentText, 'editorGhostText.foreground': p.faint,
    'editorUnicodeHighlight.border': p.warning,
    'peekView.border': p.accent, 'peekViewTitle.background': p.surface, 'peekViewEditor.background': p.bg, 'peekViewResult.background': p.surface,
    'diffEditor.insertedTextBackground': p.type === 'light' ? '#05966922' : '#34d39922', 'diffEditor.removedTextBackground': p.type === 'light' ? '#e11d4822' : '#fb718522',
    'editorGutter.addedBackground': p.success, 'editorGutter.modifiedBackground': p.accent, 'editorGutter.deletedBackground': p.error,
    // Search
    'search.resultsInfoForeground': p.muted, 'searchEditor.findMatchBackground': p.findMatchOther,
    // Terminal
    'terminal.background': p.bg, 'terminal.foreground': p.fg, 'terminal.border': p.border, 'terminalCursor.foreground': p.accent,
    'terminal.selectionBackground': p.selection, 'terminal.inactiveSelectionBackground': p.selectionInactive, 'terminal.tab.activeBorder': p.accent,
    // Dialogs
    'quickInput.list.focusBackground': p.active,
  }
  for (const [name, value] of Object.entries(p.ansi)) c[`terminal.ansi${name[0].toUpperCase()}${name.slice(1)}`] = value
  return c
}

function tokenColors(p: Palette) {
  const t = p.tokens
  const rule = (scope: string | string[], foreground?: string, fontStyle?: string) => ({ scope, settings: { ...(foreground ? { foreground } : {}), ...(fontStyle !== undefined ? { fontStyle } : {}) } })
  return [
    rule(['comment', 'punctuation.definition.comment', 'string.quoted.docstring', 'string.quoted.docstring punctuation.definition.string'], t.comment, 'italic'),
    rule(['string', 'string.quoted', 'string.template', 'punctuation.definition.string'], t.string),
    rule(['constant.character.escape', 'constant.character.format.placeholder', 'meta.format.percent', 'storage.type.format'], t.escape),
    rule(['string.regexp', 'constant.regexp'], t.regexp),
    rule(['constant.numeric', 'constant.language', 'constant.language.boolean', 'constant.other.caps', 'variable.other.constant'], t.number),
    rule(['keyword', 'keyword.control', 'storage', 'storage.type', 'storage.modifier', 'keyword.other', 'keyword.operator.new', 'keyword.operator.expression',
      'keyword.operator.logical.python', 'keyword.operator.wordlike', 'keyword.control.import', 'keyword.control.from', 'variable.language.this', 'support.type.primitive'], t.keyword),
    rule(['variable.language.special.self', 'variable.parameter.function.language.special.self', 'variable.language.self', 'variable.language.this', 'variable.language.super'], t.self, 'italic'),
    rule(['keyword.operator', 'punctuation.separator.key-value', 'keyword.operator.assignment', 'keyword.operator.arithmetic', 'keyword.operator.comparison'], t.operator),
    rule(['punctuation', 'meta.brace', 'punctuation.separator', 'punctuation.terminator', 'punctuation.accessor'], t.punctuation),
    rule(['punctuation.definition.template-expression', 'punctuation.section.embedded'], t.keyword),
    rule(['entity.name.function', 'meta.function-call.generic', 'support.function.any-method', 'meta.function-call entity.name.function', 'variable.function'], t.function),
    rule(['support.function', 'support.function.builtin', 'support.type.python', 'support.variable', 'support.constant'], t.builtin),
    rule(['entity.name.type', 'entity.name.class', 'support.class', 'entity.other.inherited-class', 'entity.name.type.class', 'support.type', 'entity.name.namespace', 'storage.type.class.jsdoc'], t.type),
    rule(['meta.decorator', 'entity.name.function.decorator', 'punctuation.definition.decorator', 'support.type.decorator'], t.decorator),
    rule(['variable.parameter', 'meta.function.parameters variable', 'variable.parameter.function'], t.parameter),
    rule(['variable.other.property', 'variable.other.object.property', 'meta.object-literal.key', 'support.type.property-name'], t.property),
    rule(['invalid', 'invalid.illegal'], p.error),
    rule(['markup.bold'], undefined, 'bold'), rule(['markup.italic'], undefined, 'italic'), rule(['markup.heading'], t.keyword, 'bold'),
  ]
}

function themeJson(p: Palette, name: string): string {
  return JSON.stringify({ name, type: p.type, semanticHighlighting: false, colors: colors(p), tokenColors: tokenColors(p) })
}

let registered = false

/** Registers the two themes as a built-in extension. Call before `initialize()`. */
export function registerThemes(): void {
  if (registered) return
  registered = true
  const { registerFileUrl } = registerExtension({
    name: 'drafttrace-themes', publisher: 'drafttrace', version: '1.0.0', engines: { vscode: '*' },
    contributes: {
      themes: [
        { id: THEME_IDS.light, label: THEME_IDS.light, uiTheme: 'vs', path: './light.json' },
        { id: THEME_IDS.dark, label: THEME_IDS.dark, uiTheme: 'vs-dark', path: './dark.json' },
      ],
    },
  }, undefined, { system: true }) as RegisterLocalExtensionResult // no extension host needed: themes are declarative
  const asUrl = (json: string) => `data:application/json;charset=utf-8,${encodeURIComponent(json)}`
  registerFileUrl('light.json', asUrl(themeJson(light, THEME_IDS.light)))
  registerFileUrl('dark.json', asUrl(themeJson(dark, THEME_IDS.dark)))
}
