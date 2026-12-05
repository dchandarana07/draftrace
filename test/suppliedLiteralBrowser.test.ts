/** Opt-in real Chrome regression: DRAFTTRACE_BROWSER_TESTS=1 npx vitest run test/suppliedLiteralBrowser.test.ts */
import { afterAll,beforeAll,describe,expect,it } from 'vitest'
import { build } from 'esbuild'
import { createServer,type Server } from 'node:http'
import { chromium,type Browser,type Page } from 'playwright-core'
import { readLiteralAnswer,typeLiteralKey } from '../scripts/sim/supplied-answers'

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS!=='1')('literal supplied answers through Chrome',{ timeout: 60_000 },()=>{
  let server:Server,browser:Browser,page:Page
  beforeAll(async()=>{
    const bundle=await build({stdin:{contents:`
      import {Editor} from '@tiptap/core';
      import {extensions} from './src/editor/extensions';
      import {templateDoc} from './src/lib/quizTemplate';
      window.resetEditor=()=>{
        window.testEditor?.destroy();
        window.testEditor=new Editor({element:document.querySelector('#editor'),extensions,content:templateDoc([{prompt:'Literal notation'}])});
      };
      window.resetEditor();
    `,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'iife',platform:'browser'})
    server=createServer((req,res)=>{
      if(req.url==='/app.js'){res.setHeader('Content-Type','application/javascript');res.end(bundle.outputFiles[0].text)}
      else{res.setHeader('Content-Type','text/html');res.end('<div id="editor"></div><script src="/app.js"></script>')}
    })
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    browser=await chromium.launch({channel:'chrome',headless:true,timeout:10000})
    page=await browser.newPage()
    page.on('pageerror',error=>console.error('test browser error:',error.message))
    const address=server.address() as {port:number}
    await page.goto(`http://127.0.0.1:${address.port}`,{timeout:10000})
    await page.locator('.ProseMirror').waitFor({timeout:10000})
  },30000)
  afterAll(async()=>{
    await browser?.close()
    if(server){server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
  })
  it('reproduces the digit-triggered substitution and missed undo window',async()=>{
    await page.locator('.ProseMirror > p').first().click()
    await page.keyboard.type('x^2')
    expect(await readLiteralAnswer(page,0)).toBe('x²')
    await page.keyboard.type(' ')
    await page.keyboard.press('Backspace')
    expect(await readLiteralAnswer(page,0)).not.toBe('x^2 ')
  })
  it('preserves superscripts, multiplication, equals-triggered rules and linebreaks by immediate checking',async()=>{
    await page.evaluate('window.resetEditor()')
    await page.locator('.ProseMirror > p').first().click()
    const target='x^2 x^3 2x3 != **literal**\n\n"quoted" -- end.'
    let before='',undos=0
    for(const ch of target){
      const result=await typeLiteralKey(page,0,{kind:'char',ch,t:0,intended:true},before)
      before=result.expected;undos+=result.autoformatUndos
    }
    expect(await readLiteralAnswer(page,0)).toBe(target)
    expect(undos).toBeGreaterThanOrEqual(4)
    const correction=await typeLiteralKey(page,0,{kind:'backspace',t:0},before)
    expect(correction.expected).toBe(target.slice(0,-1))
    expect(await readLiteralAnswer(page,0)).toBe(target.slice(0,-1))
  },30000)
})
