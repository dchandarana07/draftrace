// Writes a brotli copy (<file>.br) next to each compressible file in the
// workspace and runner bundles. The server serves those copies to browsers
// that accept brotli (server/lib/codeStatic.ts). Run after both are built
// (`npm run build` does; so does the Dockerfile).
//
// Quality 11 is slow (the 9 MB Pyodide wasm alone takes most of a minute), so
// files are compressed concurrently on libuv's thread pool, sized to the
// machine before the pool first starts.
import { availableParallelism } from 'node:os'
import { existsSync } from 'node:fs'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'

process.env.UV_THREADPOOL_SIZE ??= String(Math.max(4, availableParallelism()))
const compress = promisify(brotliCompress)

const EXTENSIONS = new Set(['.js', '.mjs', '.css', '.json', '.html', '.wasm', '.svg', '.py', '.ttf', '.tmLanguage', '.code-snippets'])
const DIRS = ['ide/dist', 'runner/dist']

async function list(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await list(file)))
    else if (EXTENSIONS.has(path.extname(entry.name))) out.push(file)
  }
  return out
}

const roots = DIRS.map((d) => path.resolve(process.cwd(), d))
const missing = roots.filter((d) => !existsSync(d))
if (missing.length) {
  console.error(`compress-code-static: not built yet: ${missing.map((d) => path.relative(process.cwd(), d)).join(', ')}`)
  process.exit(1)
}

const started = Date.now()
const results = await Promise.all((await Promise.all(roots.map(list))).flat().map(async (file) => {
  const raw = await readFile(file)
  if (raw.length < 1024) return null
  const packed = await compress(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
  if (packed.length >= raw.length * 0.9) return null
  await writeFile(file + '.br', packed)
  return { before: raw.length, after: packed.length }
}))
const done = results.filter(Boolean)
const mb = (n) => (n / 1048576).toFixed(1)
const sum = (k) => done.reduce((s, r) => s + r[k], 0)
console.log(`compressed ${done.length} files: ${mb(sum('before'))} MB -> ${mb(sum('after'))} MB in ${((Date.now() - started) / 1000).toFixed(1)} s`)
