import { recoveryText } from '../lib/recoveryText'
import { downloadName, downloadTextFile } from '../lib/studentUx'

/**
 * The two ways to save a preserved local copy: readable text first (what a
 * student can open and paste back), and the exact recovery file second (what
 * an instructor needs to restore it — lossless, but markup to a person).
 */
export function RecoveryDownloads({
  raw,
  title,
  className = '',
  buttonClassName = 'font-medium underline underline-offset-2',
}: {
  raw: string
  /** Document or quiz title, for the file names. */
  title?: string
  className?: string
  buttonClassName?: string
}) {
  const text = recoveryText(raw)
  return (
    <span className={`inline-flex flex-wrap items-center gap-x-3 gap-y-1 ${className}`}>
      {text !== null && (
        <button
          type="button"
          className={buttonClassName}
          onClick={() => downloadTextFile(downloadName(title, 'local-copy', 'txt'), text)}
        >
          Download as text (.txt)
        </button>
      )}
      <button
        type="button"
        className={buttonClassName}
        title="The exact copy this browser kept. Send it to your instructor if anything is missing."
        onClick={() => downloadTextFile(downloadName(title, 'recovery-file', 'json'), raw, 'application/json')}
      >
        {text !== null ? 'Recovery file for your instructor (.json)' : 'Download local copy (.json)'}
      </button>
    </span>
  )
}
