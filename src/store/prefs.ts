/**
 * Per-user UI preferences, mirrored server-side. The contract: whatever state
 * a user leaves the interface in — unit choice, which panels are expanded,
 * panel order, replay speed — is the state they find on next login.
 */
import { create } from 'zustand'
import { api } from '../lib/api'

export type UiPrefs = {
  /** Count unit in category tables. */
  unit?: 'words' | 'sentences'
  /** Per-panel expansion (key → expanded): the report header's process
   *  details ('summary-fine') and the collapsible report panels
   *  ('typing-automation', 'revision-detail'). Missing = collapsed. */
  expanded?: Record<string, boolean>
  /** Time Flow playback: 'auto' (adaptive) or a fixed multiplier. */
  replaySpeed?: 'auto' | number
}

type PrefsStore = {
  prefs: UiPrefs
  loaded: boolean
  load: () => Promise<void>
  set: <K extends keyof UiPrefs>(key: K, value: UiPrefs[K]) => void
  setExpanded: (panel: string, expanded: boolean) => void
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
function scheduleSave(prefs: UiPrefs) {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    api.putPrefs(prefs).catch(() => undefined) // best-effort; UI state is the source
  }, 800)
}

export const usePrefsStore = create<PrefsStore>((set, get) => ({
  prefs: {},
  loaded: false,
  load: async () => {
    if (get().loaded) return
    try {
      const { prefs } = await api.getPrefs()
      set({ prefs: (prefs as UiPrefs) ?? {}, loaded: true })
    } catch {
      set({ loaded: true })
    }
  },
  set: (key, value) => {
    const prefs = { ...get().prefs, [key]: value }
    set({ prefs })
    scheduleSave(prefs)
  },
  setExpanded: (panel, expanded) => {
    const prefs = {
      ...get().prefs,
      expanded: { ...(get().prefs.expanded ?? {}), [panel]: expanded },
    }
    set({ prefs })
    scheduleSave(prefs)
  },
}))
