// Opens a page in headless Chrome until it loads, so a cold Vite dev server
// has transformed the page's module graph (and finished any dependency
// re-optimisation and reload) before a browser test with tight timeouts runs.
// A cold start can take well over the 15 s those tests allow per navigation.
//
//   node scripts/warm-page.mjs http://127.0.0.1:5199/code-preview.html [timeoutMs]
//
// Loopback only. Uses installed Chrome, or CHROME_PATH.
import { chromium } from 'playwright-core'

const url = new URL(process.argv[2] ?? '')
const timeout = Number(process.argv[3] ?? 180_000)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('Only a loopback server is allowed.')

const browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }), headless: true })
try {
  const page = await browser.newPage()
  for (const pass of ['cold', 'warm']) {
    const started = Date.now()
    await page.goto(url.href, { timeout, waitUntil: 'load' })
    await page.waitForLoadState('networkidle', { timeout })
    console.log(`${pass} load of ${url.pathname}: ${Date.now() - started} ms`)
  }
} finally {
  await browser.close()
}
