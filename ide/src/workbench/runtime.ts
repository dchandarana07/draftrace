/**
 * The "Run" surface: a command in the editor title bar and command palette, an
 * output channel, and a terminal panel whose input and output we own. There is
 * no runner here; the host supplies `onRun` and talks to the terminal through
 * the returned `RunTerminal`. (Program execution is a separate spike.)
 */
import { ExtensionHostKind, registerExtension } from '@codingame/monaco-vscode-api/extensions'
import type * as vscodeApi from 'vscode'

export const RUN_COMMAND = 'drafttrace.run'

export interface RunTerminal {
  write(text: string): void
  /** Called with each chunk the student types into the terminal. */
  onInput(listener: (data: string) => void): { dispose(): void }
  /** Opens the terminal panel without moving the keyboard focus. */
  show(): void
  /** Opens the terminal panel and moves the keyboard focus into it (a program is waiting for input). */
  focus(): void
}

export interface RunRequest {
  /** Workspace-relative path of the file in the active editor, if any. */
  path?: string
  terminal: RunTerminal
  output: vscodeApi.OutputChannel
}

/** The assignment's actions besides Run, for the command palette. An attempt's workspace
 *  (session/session.ts) supplies them; elsewhere they do nothing and are not listed. */
export interface AssignmentActions {
  runTests(): void
  stop(): void
  submit(): void
  instructions(): void
  pastes(): void
}

/** Commands listed in the palette only while an attempt is open (context key `drafttrace.attempt`). */
export const ASSIGNMENT_COMMANDS: Array<[id: string, title: string, category: string, action: keyof AssignmentActions]> = [
  ['drafttrace.runTests', 'Run Tests', 'Program', 'runTests'],
  ['drafttrace.stop', 'Stop', 'Program', 'stop'],
  ['drafttrace.submit', 'Submit', 'Assignment', 'submit'],
  ['drafttrace.instructions', 'Show Instructions', 'Assignment', 'instructions'],
  ['drafttrace.pastes', 'Pastes and Notes', 'Assignment', 'pastes'],
]

export interface RuntimeHandle {
  output: vscodeApi.OutputChannel
  terminal(): RunTerminal
  /** Connects the assignment commands to the page's actions and lists them in the palette. */
  setAssignmentActions(actions: AssignmentActions): Promise<void>
}

export async function registerRuntime(root: string, onRun: (request: RunRequest) => void | Promise<void>): Promise<RuntimeHandle> {
  const { getApi } = registerExtension({
    name: 'runtime',
    publisher: 'drafttrace',
    version: '0.0.1',
    engines: { vscode: '*' },
    contributes: {
      commands: [
        { command: RUN_COMMAND, title: 'Run', category: 'Program', icon: '$(play)' },
        ...ASSIGNMENT_COMMANDS.map(([command, title, category]) => ({ command, title, category })),
      ],
      menus: {
        commandPalette: ASSIGNMENT_COMMANDS.map(([command]) => ({ command, when: 'drafttrace.attempt' })),
        // `resourcePath` is in the clause so the title bar re-renders when the active file changes.
        // The workbench passes the toolbar's file as the argument, captured when the toolbar was last
        // rendered; with no clause depending on the file, switching between two files left the Run
        // button holding the previous file (seen in the browser test).
        'editor/title': [{ command: RUN_COMMAND, group: 'navigation', when: 'resourceScheme == file && resourcePath' }],
      },
      // F5 is "run" in the editors intro students know (IDLE, Thonny); without a binding the browser
      // reloads the page. (Cmd+F5 on a Mac toggles VoiceOver, so it is not used.)
      // Ctrl+F5 (Windows/Linux) is also bound so the browser's hard reload does not fire.
      keybindings: [{ command: RUN_COMMAND, key: 'f5' }, { command: RUN_COMMAND, key: 'ctrl+f5', when: '!isMac' }],
    },
  }, ExtensionHostKind.LocalProcess, { system: true })
  const vscode = await getApi()

  const output = vscode.window.createOutputChannel('Program Output')
  const writeEmitter = new vscode.EventEmitter<string>()
  const inputEmitter = new vscode.EventEmitter<string>()
  let terminal: vscodeApi.Terminal | undefined
  // A pseudoterminal drops writes made before it is opened, so hold them until then.
  let opened = false
  const pending: string[] = []
  const runTerminal: RunTerminal = {
    write: text => {
      const data = text.replace(/\r?\n/g, '\r\n')
      if (opened) writeEmitter.fire(data)
      else pending.push(data)
    },
    onInput: listener => inputEmitter.event(listener),
    show: () => open(true),
    focus: () => open(false),
  }
  function open(preserveFocus: boolean): void {
    if (!terminal || terminal.exitStatus) {
      opened = false
      terminal = vscode.window.createTerminal({
        name: 'Program',
        pty: {
          onDidWrite: writeEmitter.event,
          open: () => { opened = true; for (const data of pending.splice(0)) writeEmitter.fire(data) },
          close: () => { terminal = undefined; opened = false },
          handleInput: (data: string) => inputEmitter.fire(data),
        },
      })
    }
    terminal.show(preserveFocus)
  }

  vscode.commands.registerCommand(RUN_COMMAND, async (uri?: vscodeApi.Uri) => {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri
    const path = target?.scheme === 'file' && target.path.startsWith(root + '/') ? target.path.slice(root.length + 1) : undefined
    runTerminal.show()
    await onRun({ path, terminal: runTerminal, output })
  })

  let actions: AssignmentActions | null = null
  for (const [id, , , action] of ASSIGNMENT_COMMANDS) vscode.commands.registerCommand(id, () => actions?.[action]())

  return {
    output,
    terminal: () => runTerminal,
    async setAssignmentActions(a) {
      actions = a
      await vscode.commands.executeCommand('setContext', 'drafttrace.attempt', true)
    },
  }
}
