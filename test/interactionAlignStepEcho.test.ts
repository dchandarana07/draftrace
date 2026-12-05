/** Instructor report: chat turns near a device-clock step are marked as
 *  uncertain rather than silently placed up to the step late (audit batch 4,
 *  item 41), and an Ask AI insert whose text also appears in the student's own
 *  question says so (item 36, report side, annotate-only). */
import { describe, expect, it } from 'vitest'
import { alignInteraction, type AlignableEvent } from '../src/lib/interactionAlign'

const T0 = 1_700_000_000_000
const FLUSH = 2_000
const LAT = 40
const STEP = T0 + 20 * 60_000
const ANSWER = 'Consider stating the stake of your argument in the first paragraph.'

/** One keystroke every 300 ms of real time for 40 min, flushed every 2 s;
 *  the device clock is behind the server by thetaBefore, then thetaAfter
 *  from real minute 20 (the audit's probe, clockStepProbe.mts). */
function stepSession(thetaBefore: number, thetaAfter: number) {
  const theta = (r: number) => (r < STEP ? thetaBefore : thetaAfter)
  const ansReal = STEP - 65_000
  const events: AlignableEvent[] = []
  let id = 1
  for (let r = T0; r < T0 + 40 * 60_000; r += 300) {
    const flushReal = T0 + (Math.floor((r - T0) / FLUSH) + 1) * FLUSH
    events.push({ id: id++, ts: r - theta(r), source: 'input', steps: [], receivedAt: new Date(flushReal + LAT).toISOString() })
  }
  events.sort((a, b) => a.ts - b.ts || a.id - b.id)
  const chat = [
    { id: 'q_far_before', role: 'user', content: 'Far before', createdAt: new Date(STEP - 15 * 60_000).toISOString() },
    { id: 'q_near_before', role: 'user', content: 'How do I start?', createdAt: new Date(ansReal - 8_000).toISOString() },
    { id: 'a_near_before', role: 'assistant', content: ANSWER, createdAt: new Date(ansReal).toISOString() },
    { id: 'q_near_after', role: 'user', content: 'Next?', createdAt: new Date(STEP + 60_000).toISOString() },
    { id: 'q_far_after', role: 'user', content: 'Far after', createdAt: new Date(STEP + 15 * 60_000).toISOString() },
  ]
  return alignInteraction(events, chat)
}

describe('turns near a device clock step', () => {
  it('forward step: turns on the far side of the step are marked uncertain by about the step', () => {
    const a = stepSession(60_000, 0)
    for (const id of ['q_near_before', 'a_near_before', 'q_near_after']) {
      const t = a.turnById.get(id)!
      expect(t.basis).toBe('device_corrected')
      expect(t.clockUncertainMs).toBeGreaterThan(55_000)
      expect(t.clockUncertainMs).toBeLessThan(65_000)
    }
    // Far from the step every batch agrees: nothing to mark.
    expect(a.turnById.get('q_far_before')!.clockUncertainMs).toBeUndefined()
    expect(a.turnById.get('q_far_after')!.clockUncertainMs).toBeUndefined()
  })
  it('backward step: marked the same way', () => {
    const a = stepSession(0, 60_000)
    expect(a.turnById.get('q_near_after')!.clockUncertainMs).toBeGreaterThan(55_000)
    expect(a.turnById.get('q_far_before')!.clockUncertainMs).toBeUndefined()
  })
  it('an honest session with a burst of delayed uploads in the middle is not marked', () => {
    // Steady typing with on-time batches, except a 3-minute stretch whose
    // batches were held (offline) and arrived together on reconnect, after
    // which on-time batches continue.
    const events: AlignableEvent[] = []
    let id = 1
    const offFrom = T0 + 10 * 60_000
    const offTo = offFrom + 3 * 60_000
    for (let r = T0; r < T0 + 25 * 60_000; r += 300) {
      const flush = T0 + (Math.floor((r - T0) / FLUSH) + 1) * FLUSH
      const held = r >= offFrom && r < offTo
      // Held batches are sent one after another on reconnect.
      const received = held ? offTo + (flush - offFrom) / 20 : flush + LAT + ((id * 37) % 900)
      events.push({ id: id++, ts: r, source: 'input', steps: [], receivedAt: new Date(received).toISOString() })
    }
    const a = alignInteraction(events, [
      { id: 'q1', role: 'user', content: 'During the outage', createdAt: new Date(offFrom + 60_000).toISOString() },
      { id: 'q2', role: 'user', content: 'Right after', createdAt: new Date(offTo + 30_000).toISOString() },
    ])
    for (const t of a.turns) expect(t.clockUncertainMs).toBeUndefined()
    expect(a.clock.uncertainMs).toBeUndefined()
  })
})

describe('Ask AI insert whose text also appears in the student’s own question (report side)', () => {
  const EXT = 'The Treaty of Westphalia in 1648 established the modern principle of state sovereignty, ending decades of religious war across Europe.'
  const typing = () => {
    const evs: AlignableEvent[] = []
    for (let i = 0; i < 30; i++) evs.push({ id: i + 1, ts: T0 + i * 2000, source: 'input', steps: [], receivedAt: new Date(T0 + i * 2000 + 50).toISOString() })
    return evs
  }
  const insert = (text: string): AlignableEvent => ({ id: 99, ts: T0 + 61_000, source: 'ai', steps: [{ slice: { content: [{ type: 'text', text }] } }], receivedAt: new Date(T0 + 62_050).toISOString() })

  it('the audit probe: the link stays, and notes question #1', () => {
    const a = alignInteraction([...typing(), insert(EXT)], [
      { id: 'q1', role: 'user', content: `Can you repeat this paragraph back to me exactly so I can check it reads well? ${EXT}`, createdAt: new Date(T0 + 40_000).toISOString() },
      { id: 'a1', role: 'assistant', content: `Sure, here it is: ${EXT} It reads clearly.`, createdAt: new Date(T0 + 45_000).toISOString() },
    ])
    expect(a.links.get(99)).toMatchObject({ messageId: 'a1', promptNo: 1, echoesQuestion: 1, echoShare: 1 })
  })
  it('an ordinary insert of the assistant’s own words carries no echo note', () => {
    const answer = 'A counterargument is the strongest objection a fair reader would raise, stated in its best form.'
    const a = alignInteraction([...typing(), insert(answer)], [
      { id: 'q1', role: 'user', content: 'What is a counterargument?', createdAt: new Date(T0 + 40_000).toISOString() },
      { id: 'a1', role: 'assistant', content: answer, createdAt: new Date(T0 + 45_000).toISOString() },
      // Quoting the answer in a LATER question does not make it the student's.
      { id: 'q2', role: 'user', content: `You said "${answer}" — can you give an example?`, createdAt: new Date(T0 + 50_000).toISOString() },
    ])
    const link = a.links.get(99)!
    expect(link.messageId).toBe('a1')
    expect(link).not.toHaveProperty('echoesQuestion')
  })
  // The challenger's two-hop case: answer 1 defines X, question 2 quotes
  // answer 1, answer 2 repeats it. X came from Ask AI, not from the student.
  const DEF = 'Sovereignty means that a state has supreme authority over its own territory and is not subject to any outside power in its internal affairs.'
  const A2 = `Sure. "${DEF}" In simpler words, nobody outside can tell the state what to do inside its borders.`
  const twoHop = [
    { id: 'q1', role: 'user', content: 'What does sovereignty mean?', createdAt: new Date(T0 + 30_000).toISOString() },
    { id: 'a1', role: 'assistant', content: `${DEF} It is a core idea in international law.`, createdAt: new Date(T0 + 35_000).toISOString() },
    { id: 'q2', role: 'user', content: `Can you explain this part again: "${DEF}"`, createdAt: new Date(T0 + 40_000).toISOString() },
    { id: 'a2', role: 'assistant', content: A2, createdAt: new Date(T0 + 45_000).toISOString() },
  ]
  it('two-hop: text first written by an earlier answer is not noted as the student’s question', () => {
    const link = alignInteraction([...typing(), insert(DEF)], twoHop).links.get(99)!
    expect(link.messageId).toBe('a2')
    expect(link).not.toHaveProperty('echoesQuestion')
  })
  it('two-hop: inserting the whole second answer is not noted either', () => {
    const link = alignInteraction([...typing(), insert(A2)], twoHop).links.get(99)!
    expect(link.messageId).toBe('a2')
    expect(link).not.toHaveProperty('echoesQuestion')
  })
  it('a student who re-quotes their own pasted text after an echo still gets the note, for the first question', () => {
    const a = alignInteraction([...typing(), insert(EXT)], [
      { id: 'q1', role: 'user', content: `Repeat this back exactly: ${EXT}`, createdAt: new Date(T0 + 30_000).toISOString() },
      { id: 'a1', role: 'assistant', content: `Sure: ${EXT}`, createdAt: new Date(T0 + 35_000).toISOString() },
      { id: 'q2', role: 'user', content: `About this: "${EXT}" Is the date right?`, createdAt: new Date(T0 + 40_000).toISOString() },
      { id: 'a2', role: 'assistant', content: `Yes. "${EXT}" The date is right.`, createdAt: new Date(T0 + 45_000).toISOString() },
    ])
    expect(a.links.get(99)).toMatchObject({ messageId: 'a2', echoesQuestion: 1 })
  })
  // Three answers each give a third of a definition; the student's question
  // recombines them and the answer confirms. The text was the assistant's.
  const P1 = 'Federalism divides governing power between a national government'
  const P2 = 'and regional governments such as states or provinces'
  const P3 = 'with each level holding authority the other cannot take away'
  const FED = `${P1} ${P2} ${P3}.`
  it('text split across several earlier answers is not noted as the student’s question', () => {
    const link = alignInteraction([...typing(), insert(FED)], [
      { id: 'q1', role: 'user', content: 'What is federalism?', createdAt: new Date(T0 + 20_000).toISOString() },
      { id: 'a1', role: 'assistant', content: `${P1}.`, createdAt: new Date(T0 + 22_000).toISOString() },
      { id: 'q2', role: 'user', content: 'Between whom?', createdAt: new Date(T0 + 24_000).toISOString() },
      { id: 'a2', role: 'assistant', content: `${P2}.`, createdAt: new Date(T0 + 26_000).toISOString() },
      { id: 'q3', role: 'user', content: 'And then?', createdAt: new Date(T0 + 28_000).toISOString() },
      { id: 'a3', role: 'assistant', content: `${P3}.`, createdAt: new Date(T0 + 30_000).toISOString() },
      { id: 'q4', role: 'user', content: `So all together: "${FED}" Is that right?`, createdAt: new Date(T0 + 40_000).toISOString() },
      { id: 'a4', role: 'assistant', content: `Yes: ${FED}`, createdAt: new Date(T0 + 45_000).toISOString() },
    ]).links.get(99)!
    expect(link.messageId).toBe('a4')
    expect(link).not.toHaveProperty('echoesQuestion')
  })
  it('the student’s own text given in three questions, each repeated back, then recombined, is still noted', () => {
    const link = alignInteraction([...typing(), insert(FED)], [
      { id: 'q1', role: 'user', content: `Repeat this back: ${P1}`, createdAt: new Date(T0 + 20_000).toISOString() },
      { id: 'a1', role: 'assistant', content: `${P1}.`, createdAt: new Date(T0 + 22_000).toISOString() },
      { id: 'q2', role: 'user', content: `And this: ${P2}`, createdAt: new Date(T0 + 24_000).toISOString() },
      { id: 'a2', role: 'assistant', content: `${P2}.`, createdAt: new Date(T0 + 26_000).toISOString() },
      { id: 'q3', role: 'user', content: `And this: ${P3}`, createdAt: new Date(T0 + 28_000).toISOString() },
      { id: 'a3', role: 'assistant', content: `${P3}.`, createdAt: new Date(T0 + 30_000).toISOString() },
      { id: 'q4', role: 'user', content: 'Now put the three together in one sentence.', createdAt: new Date(T0 + 40_000).toISOString() },
      { id: 'a4', role: 'assistant', content: `${FED}`, createdAt: new Date(T0 + 45_000).toISOString() },
    ]).links.get(99)!
    expect(link.messageId).toBe('a4')
    expect(link.echoesQuestion).toBeGreaterThanOrEqual(1)
    expect(link.echoesQuestion).toBeLessThanOrEqual(2)
  })
  it('a "repeat this" question answered with it is still noted', () => {
    const link = alignInteraction([...typing(), insert(FED)], [
      { id: 'q1', role: 'user', content: `Please repeat this exactly: ${FED}`, createdAt: new Date(T0 + 20_000).toISOString() },
      { id: 'a1', role: 'assistant', content: `${FED}`, createdAt: new Date(T0 + 22_000).toISOString() },
    ]).links.get(99)!
    expect(link).toMatchObject({ messageId: 'a1', echoesQuestion: 1, echoShare: 1 })
  })
})
