/**
 * Holds back session creation while a student's data notice is unresolved.
 * Open by default (instructors, the quiz page, tests); the student editor
 * closes it while it checks or shows the notice (useDataNotice) and opens it
 * once the notice is acknowledged. The doc store awaits it right before it
 * asks the server for a session, so no path (start-up, "new document", opening
 * an assignment) can create a session the student has not been told about.
 * It can only delay, never refuse: useDataNotice always ends in "open".
 */
let isOpen = true
let waiters: Array<() => void> = []

export const noticeGate = {
  close() { isOpen = false },
  open() {
    isOpen = true
    for (const resolve of waiters.splice(0)) resolve()
  },
  isOpen: () => isOpen,
  wait(): Promise<void> {
    return isOpen ? Promise.resolve() : new Promise((resolve) => { waiters.push(resolve) })
  },
}
