import { createHash } from 'node:crypto'
import { templateDoc } from '../src/lib/quizTemplate'
import { describe,it,expect } from 'vitest'
import { replayFromAnchor,sequenceAudit,receiptAudit,manifestAudit,planAudit,failedAttemptAudit } from '../scripts/sim/verify-supplied'
import { makePlan } from '../scripts/sim/supplied-answers'
describe('exported synthetic recording verification',()=>{
  it('reconstructs from the initial anchor without using a later answer snapshot',()=>{
    const anchor={content:{type:'doc',content:[{type:'paragraph'}]}}
    const event={clientSeq:20,ts:1,steps:[{stepType:'replace',from:1,to:1,slice:{content:[{type:'text',text:'actual input'}]}}]}
    expect(replayFromAnchor(anchor,[event]).doc.content?.[0].content?.[0].text).toBe('actual input')
    expect(replayFromAnchor(anchor,[]).doc).not.toEqual(replayFromAnchor(anchor,[event]).doc)
  })
  it('rejects lost events and backwards clocks independently of the final text',()=>{
    expect(()=>sequenceAudit([{clientSeq:1,ts:1},{clientSeq:3,ts:2}])).toThrow('sequence gaps')
    expect(()=>sequenceAudit([{clientSeq:1,ts:2},{clientSeq:2,ts:1}])).toThrow('clock went backward')
    expect(sequenceAudit([{clientSeq:3,ts:2},{clientSeq:2,ts:2}]).ties).toBe(1)
  })
  it('rejects absent or malformed event clocks instead of reporting no backwards timestamps',()=>{
    for(const ts of [undefined,null,'123',NaN,Infinity,-1]) {
      expect(()=>sequenceAudit([{clientSeq:1,ts}])).toThrow('invalid event timestamp')
    }
  })
  it('requires valid receipt and seal timestamps before certifying no post-seal events',()=>{
    const seal='2026-09-09T21:13:24.370Z'
    expect(receiptAudit([{receivedAt:seal}],seal)).toBe(0)
    expect(()=>receiptAudit([{receivedAt:'2026-09-09T21:13:24.371Z'}],seal)).toThrow('after seal')
    for(const value of [undefined,null,'not-a-date']) {
      expect(()=>receiptAudit([{receivedAt:value}],seal)).toThrow('invalid receipt timestamp')
      expect(()=>receiptAudit([{receivedAt:seal}],value)).toThrow('invalid submission timestamp')
    }
  })
})
describe('experiment manifest integrity',()=>{
  const batch=(indices:number[],model='markov')=>({inputSha256:'input-hash',assignmentId:'assignment',seed:20260909,model,indices})
  const audit=(batches:any[])=>manifestAudit(batches,'input-hash','assignment',3)
  it('accepts split canary/full manifests only with exact nonoverlapping cohort coverage',()=>{
    expect(audit([batch([0,2]),batch([1])]).byIndex.size).toBe(3)
    expect(()=>audit([batch([0,2]),batch([1,2])])).toThrow('overlapping')
    expect(()=>audit([batch([0,2])])).toThrow('incomplete')
    expect(()=>audit([batch([0,1,3])])).toThrow('out of range')
    expect(()=>audit([])).toThrow('missing batch')
  })
  it('rejects unrelated input, assignment, or model manifests',()=>{
    expect(()=>audit([{...batch([0,1,2]),inputSha256:'another-input'}])).toThrow('input hash')
    expect(()=>audit([{...batch([0,1,2]),assignmentId:'another-assignment'}])).toThrow('assignment')
    expect(()=>audit([batch([0]),batch([1,2],'personality')])).toThrow('mixed')
    expect(()=>audit([batch([0,1,2],'unknown')])).toThrow('unsupported')
  })
  const target={student_id:'synthetic_000',questions:['Q'],answers:['A specific prompt gives clear context.']}
  const fixture=(model:'markov'|'personality')=>{
    const plan=JSON.parse(JSON.stringify(makePlan(target,0,20260909,model)))
    const report={model,assignmentId:'assignment',studentId:target.student_id,seed:plan.seed,nominalWpm:plan.wpm,plannedMs:plan.totalMs,plannedErrors:plan.errors,plannedBackspaces:plan.backspaces,keysTyped:plan.keys.flat().length}
    return {plan,report,manifest:batch([0],model)}
  }
  it('accepts legacy Markov plans without accepting missing personality metadata',()=>{
    const m=fixture('markov');delete m.plan.model
    expect(()=>planAudit(target,0,m.plan,m.report,m.manifest)).not.toThrow()
    const p=fixture('personality')
    expect(()=>planAudit(target,0,p.plan,p.report,p.manifest)).not.toThrow()
    delete p.plan.model
    expect(()=>planAudit(target,0,p.plan,p.report,p.manifest)).toThrow('lacks model')
  })
  it('rejects mislabeled reports, altered personalities, and altered saved key traces',()=>{
    const p=fixture('personality')
    expect(()=>planAudit(target,0,p.plan,{...p.report,model:'markov'},p.manifest)).toThrow('report model')
    const changed=structuredClone(p.plan);changed.personality.typoRate+=0.01
    expect(()=>planAudit(target,0,changed,p.report,p.manifest)).toThrow('saved plan differs')
    const changedKeys=structuredClone(p.plan);changedKeys.keys[0][0].t++
    expect(()=>planAudit(target,0,changedKeys,p.report,p.manifest)).toThrow('saved plan differs')
  })
})

describe('explicit failed-attempt accounting',()=>{
  const target={student_id:'synthetic_000',questions:['Q'],answers:['Answer.']}
  const plan=JSON.parse(JSON.stringify(makePlan(target,0,20260909,'markov')))
  const batch={assignmentId:'assignment',model:'markov',seed:20260909}
  const report={studentId:target.student_id,assignmentId:'assignment',sessionId:'session',model:'markov',seed:plan.seed,
    nominalWpm:plan.wpm,plannedMs:plan.totalMs,plannedErrors:plan.errors,plannedBackspaces:plan.backspaces,
    keysTyped:1,pass:false,submitted:false,errors:['automatic formatting failed'],answerHashes:[]}
  it('permits partial key counts only for explicit failed attempts and still verifies the saved plan',()=>{
    expect(()=>planAudit(target,0,plan,report,batch)).toThrow('performed key count')
    expect(()=>planAudit(target,0,plan,report,batch,true)).not.toThrow()
    expect(()=>planAudit(target,0,plan,{...report,pass:true},batch,true)).toThrow('unexpectedly passed')
    expect(()=>planAudit(target,0,plan,{...report,keysTyped:-1},batch,true)).toThrow('invalid failed-attempt')
    const altered=structuredClone(plan);altered.keys[0][0].t++
    expect(()=>planAudit(target,0,altered,report,batch,true)).toThrow('saved plan differs')
  })
  it('keeps an exact automatically sealed partial recording failed and excludes it from detector statistics',()=>{
    const content=templateDoc([{prompt:'Q'}]),seal='2026-09-09T23:00:00.000Z'
    const bundle={session:{id:'session',assignmentId:'assignment',submittedAt:seal},
      submission:{autoSubmitted:true,content,replayMismatch:null},snapshots:[{ts:1,content}],
      events:[{clientSeq:1,ts:2,steps:[],receivedAt:seal}]}
    const completeReport={...report,answerHashes:target.answers.map(text=>createHash('sha256').update(text).digest('hex'))}
    const result=failedAttemptAudit(bundle,target,completeReport)
    expect(result).toMatchObject({status:'failed',exactAnswers:false,eventOnlyReplayExact:true,excludedFromDetectionSummary:true,recordingErrors:[]})
    expect(()=>failedAttemptAudit({...bundle,submission:{...bundle.submission,autoSubmitted:false}},target,completeReport)).toThrow('unexpectedly manually submitted')
    const broken={...bundle,events:[{...bundle.events[0],steps:[{stepType:'replace',from:9999,to:9999}]}]}
    expect(failedAttemptAudit(broken,target,completeReport)).toMatchObject({status:'failed',eventOnlyReplayExact:false})
    expect(failedAttemptAudit(broken,target,completeReport).recordingErrors.length).toBeGreaterThan(0)
  })
  it('does not turn missing failure evidence or identity mismatches into exceptions to the success checks',()=>{
    const bundle={session:{id:'session',assignmentId:'assignment'},events:[],snapshots:[]}
    expect(()=>failedAttemptAudit(bundle,target,{...report,errors:[]})).toThrow('lacks error')
    expect(()=>failedAttemptAudit(bundle,target,{...report,sessionId:'other'})).toThrow('session mismatch')
    expect(()=>failedAttemptAudit(bundle,target,{...report,submitted:true})).toThrow('unexpectedly reports submission')
    expect(()=>failedAttemptAudit(bundle,target,{...report,pass:true})).toThrow('unexpectedly passed')
  })
})
