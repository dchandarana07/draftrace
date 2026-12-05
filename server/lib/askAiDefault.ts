/**
 * Ask AI on an assignment DraftTrace creates by itself (a Canvas or LMS
 * launch, a Canvas sync). The column's default is On at Coach, which is right
 * on a server with an AI provider. On a server without one, students would
 * only meet "Ask AI isn't available" and a data notice about an AI provider
 * that is never used, so the row starts Off, as the New quiz dialog does
 * (src/components/QuizCreateDialog.tsx). The instructor can turn it on later.
 * Only new rows take this; an existing row keeps what its instructor set.
 */
import { openRouterConfig } from './askAiProtocol'

export function newAssignmentAskAi(env: Record<string, string | undefined> = process.env): { aiEnabled?: false } {
  return openRouterConfig(env) ? {} : { aiEnabled: false }
}
