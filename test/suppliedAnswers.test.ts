import { describe, expect, it } from 'vitest'
import { makePlan, answerTexts } from '../scripts/sim/supplied-answers'
describe('supplied-answer simulation',()=>{
  it('preserves supplied punctuation and linebreaks through the complete correction trace',()=>{
    const s={student_id:'synthetic_001',questions:['Q1','Q2'],answers:[`It's a \"quote\".\n\n**literal** café.`, 'One more answer.']}
    const p=makePlan(s,0)
    const actual=p.keys.map(keys=>keys.reduce((text,k)=>k.kind==='char'?text+k.ch:text.slice(0,-1),''))
    expect(actual).toEqual(s.answers)
    expect(p.keys.flat().some(k=>k.kind==='backspace')).toBe(true)
    expect(makePlan(s,0)).toEqual(p)
  })
  it('excludes the quiz template spacer paragraphs but retains literal answer linebreaks',()=>{
    const d={content:[{type:'blockquote'},{type:'paragraph',content:[{type:'text',text:'A'},{type:'hardBreak'},{type:'hardBreak'},{type:'text',text:'B'}]},{type:'paragraph'},{type:'blockquote'},{type:'paragraph',content:[{type:'text',text:'C'}]},{type:'paragraph'}]}
    expect(answerTexts(d)).toEqual(['A\n\nB','C'])
  })
  it('preserves exact text with one personality shared across answers and paired nominal speed',()=>{
    const s={student_id:'synthetic_001',questions:['Q1','Q2'],answers:[('A specific prompt gives context, examples, and constraints.\n\n').repeat(12),('Review the output and revise the prompt. ').repeat(12)]}
    const p=makePlan(s,0,20260909,'personality')
    expect(p.model).toBe('personality')
    expect(p.personality?.baseWpm).toBe(p.wpm)
    expect(p.wpm).toBe(makePlan(s,0).wpm)
    expect(p.readingMs).toEqual(makePlan(s,0).readingMs)
    expect(p.keys.map(keys=>keys.reduce((text,k)=>k.kind==='char'?text+k.ch:text.slice(0,-1),''))).toEqual(s.answers)
    expect(makePlan(s,0,20260909,'personality')).toEqual(p)
  })
})
