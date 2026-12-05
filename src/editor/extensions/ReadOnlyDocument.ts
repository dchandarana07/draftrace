import { Extension } from '@tiptap/core'
import { Plugin } from '@tiptap/pm/state'

/** DOM editability alone does not stop toolbar/AI commands. Once the page
 * freezes an editor, all document-changing transactions must stop too. */
export const ReadOnlyDocument = Extension.create({
  name: 'readOnlyDocument',
  addProseMirrorPlugins() {
    const editor = this.editor
    return [new Plugin({ filterTransaction: tr => !tr.docChanged || editor.isEditable || tr.getMeta('loadRecordedDocument') === true })]
  },
})
