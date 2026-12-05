/** Local-only, real-Chrome student recovery regression. No provider calls. */
import { chromium } from 'playwright-core'
import pg from 'pg'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
const API = 'http://127.0.0.1:18189'
const DATABASE = 'postgres://asuwriter:audit-local-only@127.0.0.1:55439/asuwriter'
const pool = new pg.Pool({ connectionString: DATABASE })
const run = randomUUID().slice(0,8)
const questions = [{prompt:'Explain a concept in your own words.'},{prompt:'Give a different example.'}]
const owner = randomUUID()
await pool.query('insert into users(id,handle,name,role) values($1,$2,$3,$4)',[owner,`audit-owner-${run}`,'Audit owner','instructor'])
async function quiz(label, seconds=600) {
  const id=randomUUID(), token=`audit-${run}-${label}`
  await pool.query(`insert into assignments(id,title,created_by,mode,questions,time_limit_min,published,entry_token,blind,lock_at)
    values($1,$2,$3,'quiz',$4,15,'true',$5,true,now()+($6::text||' seconds')::interval)`,[id,`Audit ${label}`,owner,JSON.stringify(questions),token,seconds])
  return {id,token}
}
const browser=await chromium.launch({channel:'chrome',headless:true})
const errors=[]
async function start(q,label) {
  const context=await browser.newContext()
  const page=await context.newPage(); page.on('pageerror',e=>errors.push(e.message))
  await page.goto(`${API}/q/${q.token}`)
  await page.getByLabel('Your full name').fill(`Audit ${label} ${run}`)
  const response=page.waitForResponse(r=>r.url().endsWith('/start') && r.request().method()==='POST')
  await page.getByRole('button',{name:'Begin',exact:true}).click()
  const {session}=await (await response).json()
  await page.locator('.ProseMirror[contenteditable=true]').waitFor()
  return {context,page,sid:session.id,deadlineAt:session.deadlineAt}
}
const norm=s=>s.replace(/\s+/g,' ').trim()
async function checkSealed(s,expected) {
  await s.page.getByText('Your answers are in.',{exact:true}).waitFor({timeout:30000})
  const r=await pool.query('select plain_text from submissions where session_id=$1',[s.sid])
  assert.equal(r.rowCount,1); assert.equal(norm(r.rows[0].plain_text),norm(expected))
  const replay=await s.context.request.get(`${API}/api/sessions/${s.sid}/doc`)
  assert.equal(replay.status(),200,await replay.text())
  assert.equal(norm((await replay.json()).plainText),norm(expected))
}
async function submit(s) {
  await s.page.getByRole('button',{name:'Submit',exact:true}).click()
  await s.page.getByRole('dialog').getByRole('button',{name:'Submit',exact:true}).click()
}
async function pendingRows(s) {
  return s.page.evaluate(sid => new Promise((resolve, reject) => {
    const open = indexedDB.open('asu-writer')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('pending', 'readonly')
      const request = tx.objectStore('pending').getAll()
      request.onsuccess = () => resolve(request.result.filter(row => row.sessionId === sid).map(row => row.ev.clientSeq))
      request.onerror = () => reject(request.error)
      tx.oncomplete = () => db.close()
    }
  }), s.sid)
}
async function recordedDoc(s, marker) {
  // Poll the server so the baseline includes the intended online text, not
  // merely the last timer tick. It will deliberately exclude the offline tail.
  for (let i = 0; i < 40; i++) {
    const response = await s.context.request.get(`${API}/api/sessions/${s.sid}/doc`)
    assert.equal(response.status(), 200, await response.text())
    const doc = await response.json()
    if (doc.plainText.includes(marker)) return doc
    await s.page.waitForTimeout(250)
  }
  assert.fail('The online baseline did not reach the local server')
}
async function sealBaseline(s, baseline) {
  // Hard assertion before a write: this session must belong to this run's
  // synthetic instructor. The URL and database are deliberately loopback-only.
  const owned = await pool.query(`select s.id from sessions s join assignments a on a.id=s.assignment_id
    where s.id=$1 and a.created_by=$2 and a.entry_token like $3`, [s.sid, owner, `audit-${run}-%`])
  assert.equal(owned.rowCount, 1, 'Refusing to seal anything except this synthetic attempt')
  const response = await s.context.request.post(`${API}/api/sessions/${s.sid}/submit`, {
    data: { content: baseline.content, plainText: baseline.plainText },
  })
  assert.equal(response.status(), 200, await response.text())
  return sealedRecord(s)
}
async function sealedRecord(s) {
  const result = await pool.query('select id, content, plain_text, created_at from submissions where session_id=$1', [s.sid])
  assert.equal(result.rowCount, 1)
  return result.rows[0]
}
async function checkLocalRecovery(s, marker, sealed, retained) {
  await s.page.getByRole('heading', { name: 'Your attempt is closed.', exact: true }).waitFor({ timeout: 30000 })
  assert.equal(await s.page.getByText('Your answers are in.', { exact: true }).count(), 0)
  await s.page.getByRole('alert').filter({ hasText: 'Some local work may not be included' }).waitFor()
  const downloadEvent = s.page.waitForEvent('download')
  await s.page.getByRole('button', { name: 'Recovery file for your instructor (.json)', exact: true }).click()
  const download = await downloadEvent
  assert.equal(download.suggestedFilename(), 'quiz-recovery-file.json')
  // The readable copy sits beside it.
  await s.page.getByRole('button', { name: 'Download as text (.txt)', exact: true }).waitFor()
  const raw = await readFile(await download.path(), 'utf8')
  assert.ok(JSON.stringify(JSON.parse(raw)).includes(marker), 'Download must contain the unsent local answer')
  assert.ok(await s.page.evaluate(key => localStorage.getItem(key), `quiz-doc-${s.sid}`), 'Original backup must survive')
  const after = await pendingRows(s)
  assert.ok(retained.length > 0, 'Fixture must contain durable offline events')
  for (const seq of retained) assert.ok(after.includes(seq), 'A rejected event was removed from the durable queue')
  assert.deepEqual(await sealedRecord(s), sealed, 'Local recovery must not rewrite the sealed submission')
  assert.ok(!sealed.plain_text.includes(marker), 'Fixture must distinguish sealed answer from unsent local copy')
  return { retainedEvents: retained.length, downloadBytes: Buffer.byteLength(raw) }
}
try {
  // Fresh template, multiline paste, offline bell, reconnect, closed download.
  const q=await quiz('offline-bell',35), s=await start(q,'offline')
  await s.page.locator('.ProseMirror > p').first().click()
  await s.page.keyboard.type('Before outage. ')
  await s.context.setOffline(true)
  await s.page.keyboard.type('Work retained while disconnected.')
  const expected=await s.page.locator('.ProseMirror').innerText()
  await s.page.getByText(/Submission pending/).first().waitFor({timeout:60000})
  assert.equal(await s.page.getByText('Your answers are in.',{exact:true}).count(),0)
  assert.ok(await s.page.evaluate(key=>localStorage.getItem(key),`quiz-doc-${s.sid}`))
  await s.context.setOffline(false)
  await checkSealed(s,expected)
  await s.page.reload()
  await s.page.getByRole('button',{name:/Continue as/}).click()
  await s.page.getByText('Your answers are in.',{exact:true}).waitFor()
  console.log('PASS offline bell/reconnect/exact replay/closed download')
  await s.context.close()

  // Resume must drain durable events before trusting server base; corrupt the
  // old backup deliberately to prove it is not silently used as current doc.
  const q2=await quiz('resume'), r=await start(q2,'resume')
  await r.page.locator('.ProseMirror > p').first().click()
  await r.page.keyboard.type('Durable answer survives a stale backup. ')
  await r.page.waitForTimeout(3000)
  await r.page.evaluate(key=>localStorage.setItem(key,JSON.stringify({type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'STALE BACKUP'}]}]})),`quiz-doc-${r.sid}`)
  // A reload's pagehide refreshes backups; inject stale copy before the next
  // bootstrap reads storage, preserving the actual queue independently.
  await r.context.addInitScript(key=>localStorage.setItem(key,JSON.stringify({type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'STALE BACKUP'}]}]})),`quiz-doc-${r.sid}`)
  await r.page.reload()
  await r.page.getByRole('button',{name:/Continue as/}).click()
  await r.page.locator('.ProseMirror[contenteditable=true]').waitFor()
  assert.match(await r.page.locator('.ProseMirror').innerText(),/Durable answer/)
  assert.doesNotMatch(await r.page.locator('.ProseMirror').innerText(),/STALE BACKUP/)
  console.log('PASS authoritative resume ignores stale backup')

  // Actual handover with both pages alive, then continue and submit.
  const second=await r.context.newPage(); second.on('pageerror',e=>errors.push(e.message))
  await second.goto(`${API}/q/${q2.token}`)
  await second.getByRole('button',{name:/Continue as/}).click()
  await second.getByRole('button',{name:'Continue here instead'}).click()
  await second.locator('.ProseMirror[contenteditable=true]').waitFor()
  await r.page.getByText('Your quiz moved to your other tab.',{exact:true}).waitFor()
  await second.locator('.ProseMirror > p').last().click()
  await second.keyboard.type('Continued after handover.')
  await second.evaluate(()=>{
    const el=document.querySelector('.ProseMirror'); const d=new DataTransfer()
    d.setData('text/html','<blockquote><p>Student pasted quote.</p></blockquote><p>Next pasted line.</p>')
    d.setData('text/plain','Student pasted quote.\nNext pasted line.')
    el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}))
  })
  assert.match(await second.locator('.ProseMirror').innerText(),/Student pasted quote/)
  const final=await second.locator('.ProseMirror').innerText()
  await submit({...r,page:second})
  await checkSealed({...r,page:second},final)
  console.log('PASS handover/pasted blockquote/submit/exact replay')
  await r.context.close()

  // Simulate a server seal while a live tab has reached its deadline offline.
  // APIRequestContext is independent of the browser's offline network switch;
  // no browser recording gets through during this synthetic external seal.
  const q3 = await quiz('sealed-offline', 20), live = await start(q3, 'sealed offline')
  await live.page.locator('.ProseMirror > p').first().click()
  await live.page.keyboard.type('Accepted before offline seal. ')
  const baseline = await recordedDoc(live, 'Accepted before offline seal.')
  await live.context.setOffline(true)
  const liveMarker = `UNSENT-LIVE-${run}`
  await live.page.keyboard.type(liveMarker)
  await live.page.waitForTimeout(350)
  const liveRows = await pendingRows(live)
  await live.page.getByText(/Submission pending/).first().waitFor({ timeout: 40000 })
  assert.equal(await live.page.getByText('Your answers are in.', { exact: true }).count(), 0)
  const liveSealed = await sealBaseline(live, baseline)
  await live.context.setOffline(false)
  const liveEvidence = await checkLocalRecovery(live, liveMarker, liveSealed, liveRows)
  console.log('PASS sealed with unsent offline work: warning/local download/retained queue/immutable answer', JSON.stringify(liveEvidence))
  await live.context.close()

  // /start returns an open attempt. Before its recovered queue can upload,
  // seal the server baseline and let the real event endpoint return 409.
  const q4 = await quiz('seal-during-recovery'), initial = await start(q4, 'recovery race')
  await initial.page.locator('.ProseMirror > p').first().click()
  await initial.page.keyboard.type('Accepted before recovery race. ')
  const recoveryBaseline = await recordedDoc(initial, 'Accepted before recovery race.')
  await initial.context.setOffline(true)
  const recoveryMarker = `UNSENT-RECOVERY-${run}`
  await initial.page.keyboard.type(recoveryMarker)
  await initial.page.waitForTimeout(350)
  const recoveryRows = await pendingRows(initial)
  await initial.page.close() // the browser is still offline: unload cannot drain
  await initial.context.setOffline(false)
  const resumedPage = await initial.context.newPage()
  resumedPage.on('pageerror', e => errors.push(e.message))
  const recovery = { ...initial, page: resumedPage }
  let recoverySealed, eventRejects = 0, startedOpen = false
  resumedPage.on('response', response => {
    if (response.url().endsWith(`/sessions/${recovery.sid}/events`) && response.status() === 409) eventRejects++
  })
  await resumedPage.route(`**/api/sessions/${recovery.sid}/events`, async route => {
    assert.ok(startedOpen, 'The seal must occur after the open /start response')
    if (!recoverySealed) recoverySealed = await sealBaseline(recovery, recoveryBaseline)
    await route.continue()
  })
  await resumedPage.goto(`${API}/q/${q4.token}`)
  const startResponse = resumedPage.waitForResponse(response => response.url().endsWith('/start'))
  // Set the boundary before the browser can act on /start and issue its drain.
  await resumedPage.route('**/api/quiz/*/start', async route => {
    const response = await route.fetch()
    const body = await response.json()
    assert.equal(body.sealed, false)
    startedOpen = true
    await route.fulfill({ response })
  })
  await resumedPage.getByRole('button', { name: /Continue as/ }).click()
  assert.equal((await (await startResponse).json()).sealed, false)
  await resumedPage.getByRole('heading', { name: 'Your attempt is closed.', exact: true }).waitFor({ timeout: 30000 })
  assert.ok(eventRejects > 0, 'The real server must reject the recovered queue after sealing')
  const recoveryEvidence = await checkLocalRecovery(recovery, recoveryMarker, recoverySealed, recoveryRows)
  assert.equal(await resumedPage.getByRole('button', { name: 'Retry recovery', exact: true }).count(), 0)
  console.log('PASS seal during recovery: actual 409/exits retries/local download/retained queue/immutable answer', JSON.stringify({ ...recoveryEvidence, eventRejects }))
  await initial.context.close()

  // Closed, unsealed attempts may recover during ingest grace, but must not
  // become editable for even one frame while the recorder drains their tail.
  const q5 = await quiz('expired-recovery', 15), expired = await start(q5, 'expired recovery')
  await expired.page.locator('.ProseMirror > p').first().click()
  await expired.page.keyboard.type('Before closing this tab. ')
  await recordedDoc(expired, 'Before closing this tab.')
  await expired.context.setOffline(true)
  const expiryMarker = `EXPIRED-TAIL-${run}`
  await expired.page.keyboard.type(expiryMarker)
  await expired.page.waitForTimeout(350)
  const expiryExpected = await expired.page.locator('.ProseMirror').innerText()
  assert.ok((await pendingRows(expired)).length > 0)
  await expired.page.close()
  await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(expired.deadlineAt) - Date.now()) + 200))
  await expired.context.setOffline(false)
  const expiredPage = await expired.context.newPage()
  expiredPage.on('pageerror', e => errors.push(e.message))
  // Detect editability exposed in the live document, including true->false
  // within one task and nodes attached while true. TipTap briefly constructs
  // a DETACHED ProseMirror view with its default true before installing the
  // editable:false plugin synchronously; that is not a writable recovery UI.
  await expiredPage.addInitScript(() => {
    window.__editableWrites = []
    const setAttribute = Element.prototype.setAttribute
    Element.prototype.setAttribute = function(name, value) {
      if (this.isConnected && String(name).toLowerCase() === 'contenteditable'
        && (String(value) === 'true' || this.getAttribute('contenteditable') === 'true')) window.__editableWrites.push(this)
      return setAttribute.call(this, name, value)
    }
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') {
          if (record.oldValue === 'true' || record.target.getAttribute('contenteditable') === 'true') window.__editableWrites.push(record.target)
        } else {
          for (const node of record.addedNodes) {
            if (!(node instanceof Element)) continue
            if (node.getAttribute('contenteditable') === 'true') window.__editableWrites.push(node)
            window.__editableWrites.push(...node.querySelectorAll('[contenteditable="true"]'))
          }
        }
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['contenteditable'], attributeOldValue: true })
  })
  let recoveryOnlyGranted = false
  await expiredPage.route('**/api/quiz/*/start', async route => {
    const response = await route.fetch(), body = await response.json()
    assert.equal(response.status(), 200)
    assert.equal(body.sealed, false)
    assert.equal(body.recoveryOnly, true)
    assert.ok(Date.parse(body.session.deadlineAt) <= body.serverNow)
    recoveryOnlyGranted = true
    await route.fulfill({ response })
  })
  const expiredResume = { ...expired, page: expiredPage }
  await expiredPage.goto(`${API}/q/${q5.token}`)
  // Check the observer itself before relying on its negative assertion.
  const probe = await expiredPage.evaluate(async () => {
    const node = document.createElement('div')
    node.className = 'ProseMirror'
    node.setAttribute('contenteditable', 'true')
    node.setAttribute('contenteditable', 'false')
    document.body.append(node)
    await Promise.resolve()
    const detachedOnly = window.__editableWrites.length
    node.setAttribute('contenteditable', 'true')
    node.setAttribute('contenteditable', 'false')
    await Promise.resolve()
    const liveTransient = window.__editableWrites.length
    window.__editableWrites = []
    node.remove()
    node.setAttribute('contenteditable', 'true')
    document.body.append(node)
    node.setAttribute('contenteditable', 'false')
    await Promise.resolve()
    const attachedWhileTrue = window.__editableWrites.length
    node.remove()
    window.__editableWrites = []
    return { detachedOnly, liveTransient, attachedWhileTrue }
  })
  assert.equal(probe.detachedOnly, 0)
  assert.ok(probe.liveTransient > 0)
  assert.ok(probe.attachedWhileTrue > 0)
  await expiredPage.getByRole('button', { name: /Continue as/ }).click()
  await checkSealed(expiredResume, expiryExpected)
  assert.ok(recoveryOnlyGranted)
  assert.equal(await expiredPage.evaluate(() => window.__editableWrites.filter(el => el.classList.contains('ProseMirror')).length), 0,
    'An expired recovery editor was briefly made editable')
  console.log('PASS recoveryOnly expired resume: zero live editable exposure/durable tail drained/exact sealed replay')
  await expired.context.close()
  assert.deepEqual(errors,[])
  console.log('PASS no uncaught browser errors')
} finally { await browser.close(); await pool.end() }
