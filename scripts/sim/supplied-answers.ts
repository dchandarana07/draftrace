/** Exact supplied-answer experiment through real Chrome UI and recorder.
 * --plan input.json emits timing estimates without browser/server changes.
 * --config private-config.json runs specified indices, preserving per-run artifacts.
 * Never retunes timing from detector scores. No event injection or clock spoofing.
 * Purpose and target: evaluates DraftTrace's own recording and typing-rhythm
 * indicators against synthetic typists, on a deployment you operate. --config
 * refuses a non-loopback `api` unless DRAFTTRACE_SIM_ALLOW_REMOTE=1 is set (and
 * then requires https).
 */
import { chromium, type Browser, type Page } from 'playwright-core'
import { markovTyper, personalityTyper, randomPersonality, rng, uniform, type Key, type Personality } from './models'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { assertSimTarget } from './targetGuard'

const hash = (v: string) => createHash('sha256').update(v).digest('hex')
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
type InputSession = { student_id: string; questions: string[]; answers: string[] }
type Input = { model: string; sessions: InputSession[] }
type TypistModel = 'markov' | 'personality'
type Config = { api: string; assignmentId: string; entryToken: string; inputFile: string; outDir: string; indices?: number[]; concurrency?: number; seed?: number; headless?: boolean; model?: TypistModel }
type Plan = { index: number; studentId: string; model: TypistModel; personality?: Personality; seed: number; wpm: number; answerHashes: string[]; keys: Key[][]; readingMs: number[]; reviewMs: number; totalMs: number; errors: number; backspaces: number }
export function makePlan(s: InputSession, index: number, seed = 20260909, model: TypistModel = 'markov'): Plan {
  const sessionSeed = seed + index * 1009
  const r = rng(sessionSeed)
  const wpm = Math.round(uniform(r, 42, 78))
  const readingMs = s.questions.map(() => Math.round(uniform(r, 9000, 22000)))
  const personality = model === 'personality' ? randomPersonality(r, { baseWpm: wpm }) : undefined
  const traces = s.answers.map(a => personality ? personalityTyper(a, personality, r) : markovTyper(a, { wpm, wpmStd: 0 }, r))
  // Fail before creating an attempt if the model cannot reproduce the target.
  traces.forEach((tr, i) => {
    let text = ''
    for (const k of tr.keys) text = k.kind === 'char' ? text + k.ch : text.slice(0, -1)
    assert.equal(text, s.answers[i], `trace target mismatch ${s.student_id} answer ${i}`)
  })
  const reviewMs = Math.round(uniform(r, 8000, 18000))
  return { index, studentId: s.student_id, model, personality, seed: sessionSeed, wpm, answerHashes: s.answers.map(hash), keys: traces.map(t => t.keys), readingMs, reviewMs, totalMs: traces.reduce((n,t) => n+t.totalMs, 0)+readingMs.reduce((a,b)=>a+b,0)+reviewMs, errors: traces.reduce((n,t)=>n+t.errors,0), backspaces: traces.reduce((n,t)=>n+t.backspaces,0) }
}
export function answerTexts(content: any): string[] {
  const text = (n: any): string => n.type === 'text' ? n.text : n.type === 'hardBreak' ? '\n' : (n.content ?? []).map(text).join('')
  const answers: string[] = []
  for (const n of content.content ?? []) {
    if (n.type === 'blockquote') answers.push('')
    else if (answers.length && text(n) !== '') answers[answers.length-1] += (answers[answers.length-1] ? '\n\n' : '') + text(n)
  }
  return answers
}
export function readLiteralAnswer(page:Page,questionIndex:number):Promise<string> {
  assert.ok(Number.isInteger(questionIndex)&&questionIndex>=0)
  return page.evaluate(`(() => {
    const block=document.querySelectorAll('.ProseMirror > blockquote')[${questionIndex}];
    if(!block)throw new Error('missing question block');
    const read=n => n.nodeType===Node.TEXT_NODE ? n.textContent??'' : n instanceof HTMLBRElement ? (n.classList.contains('ProseMirror-trailingBreak')?'':'\\n') : Array.from(n.childNodes).map(read).join('');
    let n=block.nextElementSibling;const parts=[];
    while(n&&n.tagName!=='BLOCKQUOTE'){if(read(n)!=='')parts.push(read(n));n=n.nextElementSibling;}
    return parts.join('\\n\\n');
  })()`)
}
/** Check immediately after EVERY key: digits and '=' also trigger Typography.
 * Undo must precede the next character, which clears TipTap's input-rule undo.
 * This uses keyboard input only; it never sets document state programmatically.
 */
export async function typeLiteralKey(page:Page,questionIndex:number,key:Key,before:string) {
  if(key.kind==='backspace')await page.keyboard.press('Backspace')
  else if(key.ch==='\n')await page.keyboard.press('Shift+Enter')
  else await page.keyboard.type(key.ch)
  const expected=key.kind==='backspace'?before.slice(0,-1):before+key.ch
  let autoformatUndos=0
  if(await readLiteralAnswer(page,questionIndex)!==expected) {
    assert.equal(key.kind,'char','backspace produced unexpected literal text')
    await page.keyboard.press('Backspace')
    assert.equal(await readLiteralAnswer(page,questionIndex),expected,'could not undo automatic text formatting')
    autoformatUndos=1
  }
  return {expected,autoformatUndos}
}
function readInput(file: string): { input: Input; digest: string } {
  const bytes = readFileSync(file, 'utf8'); const input: Input = JSON.parse(bytes)
  assert.ok(input.sessions.length > 0)
  const ids = new Set<string>()
  for (const s of input.sessions) {
    assert.match(s.student_id, /^synthetic_\d+$/)
    assert.ok(!ids.has(s.student_id)); ids.add(s.student_id)
    assert.deepEqual(s.questions, input.sessions[0].questions)
    assert.equal(s.answers.length, s.questions.length)
    for (const a of s.answers) { assert.equal(typeof a, 'string'); assert.ok(a.length); assert.ok(!/[\u0000\r\t\uD800-\uDFFF]/u.test(a), 'unsupported control or surrogate in target') }
  }
  return { input, digest: hash(bytes) }
}
async function runStudent(browser: Browser, cfg: Config, s: InputSession, plan: Plan) {
  const dir = resolve(cfg.outDir, s.student_id)
  // Refuse duplicate attempts, including a previous interrupted run.
  assert.ok(!existsSync(dir), `existing run artifacts for ${s.student_id}; inspect before retry`)
  mkdirSync(dir, { recursive: true })
  const report: any = { studentId: s.student_id, assignmentId: cfg.assignmentId, model: plan.model, seed: plan.seed, nominalWpm: plan.wpm, answerHashes: plan.answerHashes, plannedMs: plan.totalMs, plannedErrors: plan.errors, plannedBackspaces: plan.backspaces, startedAt: new Date().toISOString(), headless: cfg.headless !== false, eventPosts: 0, eventPostsOk: 0, failedEventPosts: 0, keysTyped: 0, submitted: false, pass: false, errors: [] }
  const save = () => writeFileSync(resolve(dir,'report.json'), JSON.stringify(report,null,2))
  save()
  writeFileSync(resolve(dir,'plan.json'), JSON.stringify(plan))
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true })
  const page = await context.newPage()
  context.setDefaultTimeout(30000)
  let submitContent: any; let inflight = 0
  page.on('pageerror', () => { report.errors.push('uncaught browser error'); save() })
  page.on('request', req => {
    if (/\/events$/.test(req.url()) && req.method()==='POST') { inflight++; report.eventPosts++ }
    if (/\/submit$/.test(req.url()) && req.method()==='POST') { submitContent=req.postDataJSON(); writeFileSync(resolve(dir,'submitted-request.json'),JSON.stringify(submitContent)) }
  })
  page.on('response', res => {
    if (/\/events$/.test(res.url()) && res.request().method()==='POST') { inflight--; if(res.status()===200) report.eventPostsOk++; else report.failedEventPosts++ }
  })
  page.on('requestfailed', req => { if (/\/events$/.test(req.url()) && req.method()==='POST') { inflight--; report.failedEventPosts++ } })
  const started = performance.now()
  try {
    const startResponse = page.waitForResponse(res => /\/api\/quiz\/.*\/start$/.test(res.url()) && res.request().method()==='POST', {timeout:60000})
    await page.goto(`${cfg.api}/q/${cfg.entryToken}`, { waitUntil: 'domcontentloaded' })
    await page.locator('#quiz-name').fill(`SYNTHETIC ${s.student_id}`)
    await page.getByRole('button',{name:'Begin',exact:true}).click()
    const response = await startResponse
    assert.equal(response.status(),200,'quiz start failed')
    const start = await response.json()
    assert.equal(start.session.assignmentId, cfg.assignmentId, 'wrong assignment')
    report.sessionId = start.session.id
    save()
    await page.locator('.ProseMirror[contenteditable="true"]').waitFor()
    for (let qi=0; qi<s.answers.length; qi++) {
      await sleep(plan.readingMs[qi])
      // The actual locked question block identifies the corresponding answer.
      await page.locator('.ProseMirror > blockquote').nth(qi).locator('xpath=following-sibling::p[1]').click()
      await page.keyboard.press('Home')
      let previous = 0
      let expected = ''
      for (const k of plan.keys[qi]) {
        await sleep(k.t-previous); previous=k.t // retain original gaps; never catch up in a burst
        const typed=await typeLiteralKey(page,qi,k,expected)
        expected=typed.expected
        report.autoformatUndos=(report.autoformatUndos??0)+typed.autoformatUndos
        report.keysTyped++
        if(report.keysTyped % 200===0) { report.elapsedMs=Math.round(performance.now()-started); save() }
      }
      report.completedAnswers=qi+1; save()
    }
    await sleep(plan.reviewMs)
    // The app's own local backup is our document, not a simulator-created model.
    const local = await page.evaluate(sid => {
      const raw=localStorage.getItem(`quiz-doc-${sid}`); return raw ? JSON.parse(raw) : null
    },report.sessionId)
    assert.ok(local,'missing app document backup')
    assert.deepEqual(answerTexts(local),s.answers,'visible answers differ from supplied answers')
    writeFileSync(resolve(dir,'editor-document.json'),JSON.stringify(local))
    await page.screenshot({path:resolve(dir,'before-submit.png'),fullPage:true})
    let replay: any
    for(let attempt=0;attempt<15;attempt++) {
      const r=await context.request.get(`${cfg.api}/api/sessions/${report.sessionId}/doc`)
      if(r.ok()) { replay=await r.json(); if(JSON.stringify(answerTexts(replay.content))===JSON.stringify(s.answers) && inflight===0) break }
      await sleep(2000)
    }
    assert.ok(replay,'missing server replay')
    assert.deepEqual(answerTexts(replay.content),s.answers,'pre-submit replay differs')
    assert.deepEqual(replay.content,local,'pre-submit document structure differs')
    writeFileSync(resolve(dir,'replay-before-submit.json'),JSON.stringify(replay))
    await page.getByRole('button',{name:'Submit',exact:true}).first().click()
    await page.getByRole('dialog').getByRole('button',{name:'Submit',exact:true}).click()
    await page.getByText('Your answers are in').waitFor({timeout:60000})
    assert.ok(submitContent,'submission request was not observed')
    assert.deepEqual(answerTexts(submitContent.content),s.answers,'submitted request differs')
    const final=await context.request.get(`${cfg.api}/api/sessions/${report.sessionId}/doc`)
    assert.equal(final.status(),200)
    const finalDoc=await final.json()
    assert.deepEqual(answerTexts(finalDoc.content),s.answers,'sealed document differs')
    assert.deepEqual(finalDoc.content,submitContent.content,'sealed document structure differs')
    const state=await context.request.get(`${cfg.api}/api/sessions/${report.sessionId}`)
    const stateJson=await state.json(); assert.ok(stateJson.session.submittedAt,'server has not sealed attempt')
    writeFileSync(resolve(dir,'sealed-document.json'),JSON.stringify(finalDoc))
    report.submitted=true; report.submittedAt=stateJson.session.submittedAt
    report.exactAnswers=true
    const dl=page.getByRole('link',{name:/Download/}).first()
    if(await dl.count()) {
      const href=await dl.getAttribute('href'); if(href) { const data=await context.request.get(new URL(href,cfg.api).toString()); assert.ok(data.ok(),'download failed'); writeFileSync(resolve(dir,'answer.docx'),await data.body()) }
    }
    await page.screenshot({path:resolve(dir,'submitted.png'),fullPage:true})
    assert.equal(report.failedEventPosts,0,'event delivery failures occurred')
    assert.equal(report.errors.length,0,'browser errors occurred')
    report.pass=true
  } catch(e) {
    report.errors.push(e instanceof Error ? e.message.split('\n')[0].slice(0,200).replace(/https?:\/\/\S+/g,'[url]') : 'run failed')
    await page.screenshot({path:resolve(dir,'failure.png'),fullPage:true}).catch(()=>{})
  } finally {
    report.elapsedMs=Math.round(performance.now()-started); report.finishedAt=new Date().toISOString();save()
    await context.close()
  }
  console.log(JSON.stringify({studentId:report.studentId,sessionId:report.sessionId,pass:report.pass,elapsedMs:report.elapsedMs,errors:report.errors}))
  return report
}
async function main() {
  const args=process.argv.slice(2)
  if(args[0]==='--plan') {
    const model=args[2]??'markov';assert.ok(model==='markov'||model==='personality')
    const {input,digest}=readInput(args[1]);const plans=input.sessions.map((s,i)=>makePlan(s,i,20260909,model))
    console.log(JSON.stringify({inputSha256:digest,n:plans.length,minMinutes:Math.min(...plans.map(p=>p.totalMs))/60000,maxMinutes:Math.max(...plans.map(p=>p.totalMs))/60000,meanMinutes:plans.reduce((n,p)=>n+p.totalMs,0)/plans.length/60000},null,2));return
  }
  assert.equal(args[0],'--config')
  const cfg:Config=JSON.parse(readFileSync(args[1],'utf8')); cfg.api=cfg.api.replace(/\/$/,'')
  assert.ok(cfg.model===undefined||cfg.model==='markov'||cfg.model==='personality','unsupported model')
  assertSimTarget(cfg.api) // loopback (http or https) only, or https with DRAFTTRACE_SIM_ALLOW_REMOTE=1; before any file write or browser launch
  const {input,digest}=readInput(cfg.inputFile); const indices=cfg.indices ?? input.sessions.map((_,i)=>i)
  assert.equal(new Set(indices).size,indices.length)
  const plans=indices.map(i=>{assert.ok(Number.isInteger(i)&&i>=0&&i<input.sessions.length);return makePlan(input.sessions[i],i,cfg.seed,cfg.model)})
  const concurrency=cfg.concurrency??8;assert.ok(Number.isInteger(concurrency)&&concurrency>0&&concurrency<=16)
  mkdirSync(cfg.outDir,{recursive:true})
  writeFileSync(resolve(cfg.outDir,`batch-${indices[0]}-${indices.at(-1)}.json`),JSON.stringify({inputSha256:digest,assignmentId:cfg.assignmentId,indices,concurrency,model:cfg.model??'markov',seed:cfg.seed??20260909,createdAt:new Date().toISOString()},null,2))
  const browser=await chromium.launch({headless:cfg.headless!==false,channel:'chrome'})
  const reports:any[]=[];let next=0
  try {
    await Promise.all(Array.from({length:Math.min(concurrency,plans.length)},async()=>{
      while(next<plans.length) { const p=plans[next++]; reports.push(await runStudent(browser,cfg,input.sessions[p.index],p)) }
    }))
  } finally {await browser.close()}
  console.log(JSON.stringify({completed:reports.length,passed:reports.filter(r=>r.pass).length}))
  if(reports.some(r=>!r.pass))process.exitCode=1
}
if(process.argv[1]?.endsWith('supplied-answers.ts')) main().catch(e=>{console.error(e.message);process.exitCode=1})
