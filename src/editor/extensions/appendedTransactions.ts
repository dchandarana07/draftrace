import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'

// ── Appended transactions ──────────────────────────────────────────────────
// TipTap emits 'transaction' for the ROOT transaction only. Changes that
// plugins append to it (the Link autolink mark, markdown paste rules, the
// core clearDocument fix after select-all + delete, table fixes) land in the
// editor's document but never reach the recorder, so the server's replay
// silently diverged from what the student sees. This observer never changes
// anything: it notes each appended document change under its root
// transaction, and the recorder folds those steps into the root's event
// (same event, same time: no extra event, so nothing reads as a 0 ms burst).
const appendedByRoot = new WeakMap<Transaction, Transaction[]>()

/** The document-changing transactions plugins appended to `root`, in the
 *  order they were applied. Each is handed over once. */
export function takeAppendedTransactions(root: Transaction): Transaction[] {
  const list = appendedByRoot.get(root)
  if (!list) return []
  appendedByRoot.delete(root)
  return list
}

/** The observing plugin (exported for tests). */
export function appendedTransactionObserver(): Plugin {
  return new Plugin({
    key: new PluginKey('recordAppendedTransactions'),
    appendTransaction(transactions) {
      for (const tr of transactions) {
        const root = tr.getMeta('appendedTransaction') as Transaction | undefined
        if (!root || !tr.docChanged) continue
        const list = appendedByRoot.get(root) ?? []
        if (!list.includes(tr)) list.push(tr)
        appendedByRoot.set(root, list)
      }
      return null
    },
  })
}
