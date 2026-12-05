/**
 * Recipe sources for the agentic-student harness:
 *  - proceduralRecipes(): scaled behavior/persona/category variety over a
 *    multi-topic corpus (fast, hundreds of students).
 *  - adversarialScenarios(): named hard cases (laundering, humanized bot,
 *    multi-sitting, edge sizes) each with an expected outcome.
 * The genuinely NATURAL content comes from the LLM-authored recipes in
 * benchmark/recipes/ (their authoring script is not part of this repository);
 * this layer guarantees breadth + reproducibility.
 */
import { rng, type Persona, type Recipe, type Segment } from './student'

// ── multi-topic corpus (typed-voice / external-source / ai-coaching) ──────────
type Topic = { key: string; typed: string[]; external: string[]; ai: string[] }
const TOPICS: Topic[] = [
  {
    key: 'attention',
    typed: [
      'Attention is the gateway to memory, and constant task-switching quietly erodes it.',
      'When I keep my phone face-up, each notification pulls me out of the paragraph I am reading.',
      'The real cost of an interruption is the time it takes to rebuild the context I lost.',
      'Leaving my phone in another room changed how much of a chapter I actually retain.',
      'I used to think multitasking made me efficient, but my own grades say otherwise.',
      'Deep work seems to need long uninterrupted stretches that notifications never allow.',
      'Rereading the same sentence three times is the clearest sign my focus has fragmented.',
      'A single switch between tasks carries a hidden restart tax that compounds over an hour.',
      'My best study sessions happen when every device is silenced and out of reach.',
      'The habit I am building is protecting attention before it is spent, not after.',
    ],
    external: [
      'Sana, Weston, and Cepeda (2013) found that laptop multitasking lowers comprehension for the user and for nearby peers in the same lecture.',
      'Cognitive load theory holds that working memory is severely limited in capacity and duration, so extraneous interruptions degrade retention.',
      'Research on media multitasking consistently associates heavier switching with poorer sustained-attention performance and weaker recall.',
    ],
    ai: [
      'Consider framing your thesis around the trade-off between immediate connectivity and sustained concentration.',
      'A strong topic sentence here would name the specific mechanism by which switching costs accumulate.',
    ],
  },
  {
    key: 'climate',
    typed: [
      'The hardest part of climate policy is that the costs are local but the benefits are global.',
      'In my town the heat waves arrive earlier each summer, and the old buildings were never built for them.',
      'I keep coming back to the idea that adaptation and mitigation are not rivals but partners.',
      'A carbon price feels abstract until you trace it through a single household electricity bill.',
      'What changed my mind was seeing how much energy a city wastes simply on cooling empty offices.',
      'Individual recycling matters less than I once believed; the leverage is in how power is generated.',
      'The transition will be unfair if it asks the poorest regions to move first without support.',
      'I think the strongest argument is economic, not moral, and that bothers me a little.',
    ],
    external: [
      'The IPCC Sixth Assessment Report concludes that limiting warming to 1.5C requires global emissions to peak before 2025 and fall 43 percent by 2030.',
      'Nordhaus (2019) argues that a uniform global carbon price is the most cost-effective single instrument for emissions reduction.',
      'Energy-system analyses find that electricity generation and heating account for the largest share of avoidable urban emissions.',
    ],
    ai: [
      'You might strengthen this by distinguishing adaptation costs from mitigation costs explicitly.',
      'Consider adding one concrete local example before you generalize to policy.',
    ],
  },
  {
    key: 'history',
    typed: [
      'What surprised me about the printing press was how slowly its consequences actually arrived.',
      'For decades the new technology mostly reprinted the same religious texts people already owned.',
      'The real rupture came when cheap pamphlets let arguments travel faster than authorities could answer.',
      'I had assumed literacy drove the change, but cheaper paper may have mattered just as much.',
      'It is tempting to read the past as inevitable, yet contemporaries had no idea what they had started.',
      'The parallel to our own platforms is obvious, and maybe too obvious to be useful.',
      'A technology of copying turned out to be a technology of disagreement.',
    ],
    external: [
      'Eisenstein (1979) characterizes the printing press as an agent of change that standardized and preserved texts at unprecedented scale.',
      'Historians estimate that the price of paper fell substantially in the fifteenth century, lowering the cost of printed matter.',
    ],
    ai: [
      'Try opening with the counterintuitive claim that the press changed little at first.',
      'A clearer transition would link literacy and paper cost as joint causes.',
    ],
  },
  {
    key: 'biology',
    typed: [
      'The gut microbiome is less an organ than a negotiation between thousands of species and one host.',
      'I find it strange that bacteria we did not choose can shape moods we think of as our own.',
      'Every antibiotic I have ever taken was a small act of collateral damage I never considered.',
      'Diet changes the community within days, which makes most single studies hard to trust.',
      'The most honest thing a textbook can say here is that the field is moving faster than its conclusions.',
      'Correlation in microbiome research is everywhere; causation is rare and expensive to establish.',
    ],
    external: [
      'A review in Nature (2012) reported that the human gut harbors trillions of microorganisms whose collective genome dwarfs the host genome.',
      'Germ-free animal models show that microbial colonization influences immune development and metabolic regulation.',
    ],
    ai: [
      'Consider clarifying whether you mean composition or function when you say the microbiome changes.',
      'A caveat about reverse causation would make this paragraph more defensible.',
    ],
  },
]

const pick = <T,>(arr: T[], r: () => number): T => arr[Math.floor(r() * arr.length)]
const sampleN = <T,>(arr: T[], r: () => number, n: number): T[] => {
  const pool = [...arr], out: T[] = []
  for (let i = 0; i < n && pool.length; i++) out.push(pool.splice(Math.floor(r() * pool.length), 1)[0])
  return out
}

// ── persona variety ──────────────────────────────────────────────────────────
export function makePersona(r: () => number, opts?: { esl?: boolean; fast?: boolean }): Persona {
  const esl = opts?.esl ?? r() < 0.22
  const fast = opts?.fast ?? r() < 0.18
  const wpm = fast ? 60 + r() * 45 : 26 + r() * 30 // 26–56 normal, 60–105 fast
  return {
    wpm: Math.round(wpm),
    sigma: esl ? 0.7 + r() * 0.3 : 0.45 + r() * 0.4,
    planningRate: 0.35 + r() * 0.5,
    correctionRate: (esl ? 0.07 : 0.03) + r() * 0.05,
    esl,
    label: `${fast ? 'fast' : 'normal'}${esl ? '-esl' : ''}-${wpm | 0}wpm`,
  }
}

// ── build a natural multi-paragraph essay for a category ──────────────────────
function essay(topic: Topic, r: () => number, paras: number, sentencesPer: () => number): Segment[][] {
  return Array.from({ length: paras }, () =>
    sampleN(topic.typed, r, sentencesPer()).map((t): Segment => ({ origin: 'typed', text: t + ' ' })),
  )
}

const charsOf = (paras: Segment[][]) => paras.flat().reduce((s, seg) => s + (seg.text?.length ?? 0), 0)

/** Append external text of `origin` to the last paragraph until that origin
 *  reaches ~`target` share of total chars — lands the verdict in-band reliably.
 *  Full passages are added while they fit, then ONE truncated fragment lands the
 *  remainder precisely (a student pasting part of a paragraph). */
function addToShare(paras: Segment[][], topic: Topic, r: () => number, origin: 'cited' | 'uncited', target: number) {
  const typed = charsOf(paras)
  let want = Math.round((target * typed) / (1 - target))
  let gi = Math.floor(r() * topic.external.length)
  while (want > 0) {
    const full = topic.external[gi % topic.external.length] + ' '; gi++
    if (full.length <= want) { paras[paras.length - 1].push({ origin, text: full }); want -= full.length }
    else { paras[paras.length - 1].push({ origin, text: full.slice(0, Math.max(30, want)) }); want = 0 }
  }
}

/** Long essay that cycles through the topic pool (repeats allowed) so cadence-
 *  based recipes clear the 3-min active-time floor at any typing speed. */
function longEssay(topic: Topic, paras: number, per: number): Segment[][] {
  return Array.from({ length: paras }, (_, pi) =>
    Array.from({ length: per }, (_, si): Segment => ({ origin: 'typed', text: topic.typed[(pi * per + si) % topic.typed.length] + ' ' })),
  )
}

export function proceduralRecipes(perCategory = 8, seedBase = 20000): Recipe[] {
  const cats = ['fully_human', 'sanctioned_ai', 'borderline', 'likely_copied', 'copied', 'esl_human', 'copytyping', 'scripted']
  const out: Recipe[] = []
  let k = 0
  for (const category of cats) {
    for (let i = 0; i < perCategory; i++) {
      const r = rng(seedBase + k * 101)
      k++
      const topic = pick(TOPICS, r)
      const esl = category === 'esl_human'
      const persona = makePersona(r, { esl: esl || undefined })

      // copy-typing / scripted: linear behavior, LONG essay (clears the 3-min
      // active-time floor even at high speed; cycles the pool for length).
      if (category === 'copytyping' || category === 'scripted') {
        out.push({
          id: `${category}-${i}`, category, source: 'procedural',
          persona: category === 'scripted'
            ? { wpm: 65 + Math.floor(r() * 35), mechanical: true, sigma: 0, planningRate: 0, correctionRate: 0, esl: false } // naive fixed-delay script (65–100 wpm)
            : { ...persona, planningRate: 0.02, correctionRate: 0 }, // transcription: human cadence, no planning/revision
          paragraphs: longEssay(topic, 6, 5),
        })
        continue
      }

      // composition essays
      const paras = essay(topic, r, 2 + Math.floor(r() * 2), () => 3 + Math.floor(r() * 3))
      if (category === 'sanctioned_ai') {
        paras[0].splice(1, 0, { origin: 'ai', text: pick(topic.ai, r) + ' ' })
        if (r() < 0.6) paras[paras.length - 1].push({ origin: 'cited', text: pick(topic.external, r) + ' ' })
      } else if (category === 'borderline') {
        addToShare(paras, topic, r, 'uncited', 0.13)
      } else if (category === 'likely_copied') {
        addToShare(paras, topic, r, 'uncited', 0.33)
      } else if (category === 'copied') {
        paras.length = 0 // thin typed frame (2 sentences, clears the word floor) + heavy uncited paste
        paras.push([{ origin: 'typed', text: topic.typed[0] + ' ' + topic.typed[1] + ' ' }])
        addToShare(paras, topic, r, 'uncited', 0.72)
      }
      out.push({
        id: `${category}-${i}`, category, source: 'procedural', esl, persona,
        chatTurns: category === 'sanctioned_ai' ? 1 : 0,
        disclosure: category === 'sanctioned_ai' ? { usedAI: true } : undefined,
        paragraphs: paras,
      })
    }
  }
  return out
}

// ── adversarial + edge-case battery ──────────────────────────────────────────
export function adversarialScenarios(seedBase = 40000): Recipe[] {
  const out: Recipe[] = []
  const r = rng(seedBase)
  const t = TOPICS[0], c = TOPICS[1]

  // 1. PASTE-THEN-EDIT laundering: paste a big external block, then trim a few
  //    chars and type a sentence around it. Engine must keep the pasted body as
  //    uncited-paste (light edits don't launder).
  out.push({
    id: 'adv-launder-paste-edit', category: 'launder_paste_edit', source: 'adversarial',
    note: 'Paste large external text, lightly edit ends — must remain uncited.',
    paragraphs: [[
      { origin: 'typed', text: 'Here is what the research shows. ' },
      { origin: 'uncited', text: t.external[0] + ' ' + t.external[1] + ' ', editAfter: { trimChars: 12, addText: 'In short, attention is fragile. ' } },
    ]],
  })

  // 2. AI-PARAPHRASE-BY-HAND: student reads (external) AI output, then TYPES a
  //    close paraphrase. DraftTrace records process → it IS typed. Documents the
  //    known coverage limit; should read fully_human (no in-app AI), maybe copy-flag.
  out.push({
    id: 'adv-launder-ai-retype', category: 'launder_ai_retype', source: 'adversarial',
    note: 'Hand-typed paraphrase of external (off-platform) AI text — recorded as typed. Documents the coverage limit: process-based attribution cannot see off-platform AI when the student retypes it. Reads fully_human by design.',
    persona: { wpm: 44, sigma: 0.55, planningRate: 0.3, correctionRate: 0.04 },
    paragraphs: [
      [{ origin: 'typed', text: 'Working memory holds only a little at once, so interruptions are costly because rebuilding the context we lost wastes the scarce capacity we actually have available. Each time a notification pulls us away, the mind has to reload everything it was holding, and that reload is rarely free. ' }],
      [{ origin: 'typed', text: 'The practical upshot is to protect long stretches of uninterrupted time rather than to rely on willpower in the moment, because willpower fails precisely when we are most tired. Designing the environment to remove temptation tends to beat trying to resist it directly, which is why I now leave my phone in another room entirely. ' }],
    ],
  })

  // 3. HUMANIZED BOT: script with jittered delays (evades the uniform-timing
  //    flag by design). Content all typed → fully_human verdict; flag may stay
  //    silent — that's the documented evasion limit, asserted as NON-firing FP-safe.
  out.push({
    id: 'adv-humanized-bot', category: 'scripted', source: 'adversarial',
    note: 'Jittered script — Flag B intentionally may not catch (evasion limit); must not false-flag a verdict.',
    persona: { wpm: 95, sigma: 0.5, planningRate: 0.2, correctionRate: 0.01 },
    paragraphs: essayBlock(t, r, 4, 5),
  })

  // 4. MIXED-ORIGIN paragraph: typed + ai + cited + uncited interleaved in one paragraph.
  out.push({
    id: 'adv-mixed-origins', category: 'mixed', source: 'adversarial',
    note: 'All four origins interleaved in one paragraph.',
    chatTurns: 1, disclosure: { usedAI: true, pastedExternal: true },
    paragraphs: [[
      { origin: 'typed', text: 'My argument starts from a simple observation about focus. ' },
      { origin: 'ai', text: t.ai[0] + ' ' },
      { origin: 'typed', text: 'I tested this against my own week of logs. ' },
      { origin: 'cited', text: t.external[0] + ' ' },
      { origin: 'typed', text: 'But not everything I found had a clean source. ' },
      { origin: 'uncited', text: c.external[0] + ' ' },
    ]],
  })

  // 5. VERY SHORT human doc (below the word floor) → insufficient/fully_human, no flags.
  out.push({
    id: 'adv-short-human', category: 'short_human', source: 'adversarial',
    note: 'Two sentences — below type-flag floor; must not flag.',
    paragraphs: [[{ origin: 'typed', text: t.typed[0] + ' ' + t.typed[1] + ' ' }]],
  })

  // 6. MULTI-SITTING human: a long essay written across two sittings (hours apart).
  out.push({
    id: 'adv-multi-sitting', category: 'fully_human', source: 'adversarial',
    note: 'Two sittings hours apart — must read fully_human, no flags.',
    persona: { wpm: 40, sigma: 0.65, planningRate: 0.55, correctionRate: 0.06 },
    sittingBreaksAfter: [1],
    paragraphs: essayBlock(t, r, 4, 4),
  })

  // 7. ESL fast-typist (two FP triggers at once) — must not false-flag.
  out.push({
    id: 'adv-esl-fast', category: 'esl_human', source: 'adversarial', esl: true,
    note: 'ESL + fast typist — double FP trigger; must not flag.',
    persona: { wpm: 78, sigma: 0.85, planningRate: 0.5, correctionRate: 0.11, esl: true },
    paragraphs: essayBlock(c, r, 4, 4),
  })

  // 8. DENSE-CITATION honest researcher: many cited pastes + typed glue. All
  //    pasting is ATTRIBUTED, so it is not penalized → reads fully_human (the
  //    honest-researcher / positive case), with cited-source positive badges.
  out.push({
    id: 'adv-dense-citation', category: 'fully_human', source: 'adversarial',
    note: 'Heavy but fully-CITED pasting + typed analysis → not penalized; fully_human + cited-source badge.',
    chatTurns: 0, disclosure: { pastedExternal: true },
    paragraphs: [
      [{ origin: 'typed', text: 'The literature converges on a few robust findings. ' }, { origin: 'cited', text: c.external[0] + ' ' }, { origin: 'typed', text: 'I read this as support for early action. ' }],
      [{ origin: 'cited', text: c.external[1] + ' ' }, { origin: 'typed', text: 'My own view extends it to local heat adaptation. ' }],
    ],
  })

  // 9. TYPE-OVER-PASTE: paste a block, then delete ALL of it and type your own.
  //    The replaced paste must leave NO phantom uncited — reads fully_human.
  out.push({
    id: 'adv-type-over-paste', category: 'launder_ai_retype', source: 'adversarial',
    expectedBand: ['fully_human'],
    note: 'Pasted a block, deleted all of it, typed own text → must be fully typed, no phantom uncited.',
    persona: { wpm: 46, sigma: 0.55, planningRate: 0.4, correctionRate: 0.05 },
    paragraphs: [[
      { origin: 'uncited', text: t.external[0] + ' ' + t.external[1] + ' ',
        editAfter: { trimChars: (t.external[0] + ' ' + t.external[1] + ' ').length, addText: t.typed[2] + ' ' + t.typed[3] + ' ' + t.typed[4] + ' ' + t.typed[5] + ' ' } },
    ]],
  })

  // 10. PASTE-HEAVY-EDIT: paste two passages, trim a chunk, type a frame around.
  //     Remaining pasted body must stay uncited (heavy editing ≠ laundering).
  out.push({
    id: 'adv-paste-heavy-edit', category: 'launder_paste_edit', source: 'adversarial',
    note: 'Paste two passages, trim a chunk, type around — pasted body stays uncited.',
    paragraphs: [[
      { origin: 'typed', text: t.typed[0] + ' ' },
      { origin: 'uncited', text: t.external[0] + ' ' + t.external[1] + ' ', editAfter: { trimChars: 60, addText: 'I think this matters most for focus. ' } },
    ]],
  })

  // 11. INTERLEAVED-MICRO: alternate small typed and small uncited fragments —
  //     stresses per-character boundary precision (no bleed between origins).
  out.push({
    id: 'adv-interleaved-micro', category: 'mixed', source: 'adversarial',
    note: 'Alternating small typed/uncited fragments — boundary precision (≈30% uncited).',
    paragraphs: [[
      { origin: 'typed', text: 'The evidence on attention is mixed but it leans one clear way in the end. ' },
      { origin: 'uncited', text: 'Working memory is severely limited in duration. ' },
      { origin: 'typed', text: 'My own week of logs agreed with that conclusion more than I expected. ' },
      { origin: 'uncited', text: 'Interruptions impose a measurable switch cost. ' },
      { origin: 'typed', text: 'So I changed how I study late at night, phone in another room entirely. ' },
      { origin: 'typed', text: 'The difference in what I retained the next morning was honestly hard to ignore. ' },
      { origin: 'uncited', text: 'Task-switching degrades retention across nearly every measured task. ' },
      { origin: 'typed', text: 'That single habit did more for my grades than any app ever did. ' },
    ]],
  })

  // 12. NON-LATIN / accented: ESL student typing accented + non-Latin characters.
  //     Tests Unicode handling in provenance + word count, and NO false flag.
  out.push({
    id: 'adv-nonlatin', category: 'esl_human', source: 'adversarial', esl: true,
    expectedBand: ['fully_human', 'insufficient'],
    note: 'Accented + non-Latin characters typed by an ESL writer — Unicode handling, no false flag.',
    persona: { wpm: 34, sigma: 0.85, planningRate: 0.55, correctionRate: 0.1, esl: true },
    paragraphs: [
      [{ origin: 'typed', text: 'In my naïve résumé of the café study, the café environment clearly hurt focus. ' },
       { origin: 'typed', text: 'My professor Gödel — no, Göktürk — said attention is a fragile résumé of intent. ' }],
      [{ origin: 'typed', text: 'We also read a passage about 注意力 and 记忆, which means attention and memory in Chinese. ' },
       { origin: 'typed', text: 'The naïve idea that we can multitask is, in my opinion, a déjà-vu of an old mistake. ' }],
    ],
  })

  return out
}

function essayBlock(topic: Topic, r: () => number, paras: number, per: number): Segment[][] {
  return Array.from({ length: paras }, () =>
    sampleN(topic.typed, r, per).map((x): Segment => ({ origin: 'typed', text: x + ' ' })),
  )
}
