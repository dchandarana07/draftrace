/**
 * Line editing for the program terminal. The terminal hands over raw key data
 * (what xterm sends: printable text, "\r" for Enter, "\x7f" for Backspace,
 * escape sequences for arrows, a whole chunk for a paste); a program reads
 * whole lines. This turns the one into the other and says what to echo.
 *
 * DOM-free.
 */

export type LineAction =
  | { type: 'echo'; text: string }
  | { type: 'line'; text: string }
  | { type: 'eof' }
  | { type: 'interrupt' }

const ESC = '\x1b'

export class LineInput {
  private buffer = ''

  get pending(): string {
    return this.buffer
  }

  reset(): void {
    this.buffer = ''
  }

  /** Feeds one chunk of terminal input; returns what to do, in order. */
  feed(data: string): LineAction[] {
    const out: LineAction[] = []
    let echo = ''
    const flushEcho = () => {
      if (echo) out.push({ type: 'echo', text: echo })
      echo = ''
    }
    for (let i = 0; i < data.length; i++) {
      const ch = data[i]
      if (ch === ESC) {
        // Arrow keys, Home/End, function keys: CSI or SS3 sequences. Not line editing we support.
        if (data[i + 1] === '[' || data[i + 1] === 'O') {
          i += 2
          while (i < data.length && !/[A-Za-z~]/.test(data[i])) i++
        }
        continue
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\n' && data[i - 1] === '\r') continue
        echo += '\r\n'
        flushEcho()
        out.push({ type: 'line', text: this.buffer })
        this.buffer = ''
        continue
      }
      if (ch === '\x7f' || ch === '\b') {
        if (this.buffer.length === 0) continue
        const last = this.buffer.codePointAt(this.buffer.length - 1) ?? 0
        const width = last >= 0xdc00 && last <= 0xdfff && this.buffer.length >= 2 ? 2 : 1
        this.buffer = this.buffer.slice(0, this.buffer.length - width)
        echo += '\b \b'
        continue
      }
      if (ch === '\x03') {
        flushEcho()
        this.buffer = ''
        out.push({ type: 'echo', text: '^C\r\n' })
        out.push({ type: 'interrupt' })
        continue
      }
      if (ch === '\x04') {
        // End of input, as in a terminal: only on an empty line.
        if (this.buffer.length === 0) {
          flushEcho()
          out.push({ type: 'eof' })
        }
        continue
      }
      if (ch === '\x15') {
        // Ctrl+U: clear the line.
        echo += '\b \b'.repeat([...this.buffer].length)
        this.buffer = ''
        continue
      }
      if (ch < ' ' && ch !== '\t') continue
      this.buffer += ch
      echo += ch
    }
    flushEcho()
    return out
  }
}
