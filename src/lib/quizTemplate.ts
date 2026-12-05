/**
 * The quiz's in-document template — each question as a quoted block with the
 * answer space directly beneath it. Shared by the CLIENT (seeds the editor)
 * and the SERVER (creates the replay anchor snapshot at /start), so both sides
 * of the replay agree on the exact same base document. Keep this file free of
 * browser or server imports.
 */
export type TemplateQuestion = { prompt: string }

export type TemplateJSON = {
  type: 'doc'
  content: Array<Record<string, unknown>>
}

export function templateDoc(questions: TemplateQuestion[]): TemplateJSON {
  const content: Array<Record<string, unknown>> = []
  questions.forEach((q, i) => {
    content.push({
      type: 'blockquote',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', marks: [{ type: 'bold' }], text: `Question ${i + 1}. ` },
            { type: 'text', text: q.prompt },
          ],
        },
      ],
    })
    // The answer space for this question.
    content.push({ type: 'paragraph' })
    content.push({ type: 'paragraph' })
  })
  return { type: 'doc', content }
}

/** The literal prompt lines the template places in the document ("Question 1. …"),
 *  so attribution can leave them out of the student's composition. */
export function templatePromptTexts(questions: TemplateQuestion[] | null | undefined): string[] {
  return (questions ?? []).map((q, i) => `Question ${i + 1}. ${q.prompt}`)
}

/** Words the template itself contributes — subtracted from the student-facing
 *  meter. Approximate by design (a student who edits the question text skews
 *  it), so consumers clamp at zero. */
export function templateWordCount(questions: TemplateQuestion[]): number {
  return questions.reduce(
    (n, q, i) => n + `Question ${i + 1}. ${q.prompt}`.split(/\s+/).filter(Boolean).length,
    0,
  )
}
