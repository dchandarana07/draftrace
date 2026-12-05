import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EditorView } from '@tiptap/pm/view'
import { insertImageFiles } from '../src/editor/extensions/PasteCapture'
import type { Editor } from '@tiptap/react'
import { insertAiAnswer } from '../src/editor/Sidebar'

afterEach(() => vi.unstubAllGlobals())

describe('asynchronous image insert freeze', () => {
  it('does not dispatch an image whose decode finishes after submission or handover', async () => {
    let decode!: (bmp: unknown) => void
    vi.stubGlobal('createImageBitmap', () => new Promise(resolve => { decode = resolve }))
    vi.stubGlobal('FileReader', class {
      result = 'data:image/png;base64,AA=='
      onload = () => {}
      readAsDataURL() { this.onload() }
    })
    const view = { editable: true, isDestroyed: false, dispatch: vi.fn() }
    const insertion = insertImageFiles(view as unknown as EditorView, [new File(['x'], 'x.png', { type: 'image/png' })])
    view.editable = false
    decode({ width: 1, height: 1, close: vi.fn() })
    await insertion
    expect(view.dispatch).not.toHaveBeenCalled()
  })

  it('does not begin reading an image on a destroyed editor', async () => {
    const decode = vi.fn(); vi.stubGlobal('createImageBitmap', decode)
    await insertImageFiles({ editable: true, isDestroyed: true } as unknown as EditorView,
      [new File(['x'], 'x.png', { type: 'image/png' })])
    expect(decode).not.toHaveBeenCalled()
  })
})

it('the actual AI insert handler refuses a read-only editor', () => {
  // The handler is exported from the panel (insertAiAnswer), so the real code runs.
  const editor = { isEditable: false, isDestroyed: false, view: { dispatch: vi.fn() } }
  expect(insertAiAnswer(editor as unknown as Editor, 'answer')).toBe(false)
  expect(editor.view.dispatch).not.toHaveBeenCalled()
})
