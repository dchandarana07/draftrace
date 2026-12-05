/** Build the runner into dist/, ready to be served at the app's /code-runner/.
 *
 *   node build.mjs                          # packages from runner.config.json
 *   RUNNER_PY_PACKAGES=numpy,pandas node build.mjs
 *   RUNNER_PY_PACKAGES= node build.mjs      # core interpreter only
 *
 * Package wheels are not in the pyodide npm package. They are taken from
 * .cache/pyodide-packages/ or downloaded once from the official Pyodide CDN for
 * the pinned version, and always checked against the sha256 in pyodide-lock.json.
 */
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const root = dirname(fileURLToPath(import.meta.url))
const dist = join(root, 'dist')
const cacheDir = join(root, '.cache', 'pyodide-packages')
const require = createRequire(import.meta.url)
const pyodideDir = dirname(require.resolve('pyodide/package.json'))
const pyodideVersion = JSON.parse(await readFile(join(pyodideDir, 'package.json'), 'utf8')).version
const sucraseVersion = JSON.parse(await readFile(require.resolve('sucrase/package.json'), 'utf8')).version
const config = JSON.parse(await readFile(join(root, 'runner.config.json'), 'utf8'))
const wanted = process.env.RUNNER_PY_PACKAGES !== undefined
  ? process.env.RUNNER_PY_PACKAGES.split(',').map((s) => s.trim()).filter(Boolean)
  : config.pythonPackages

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

await rm(dist, { recursive: true, force: true })
await mkdir(join(dist, 'pyodide'), { recursive: true })

// ---- bundles
const common = { bundle: true, minify: true, target: 'es2022', legalComments: 'none', logLevel: 'warning', write: false }
const frame = await esbuild.build({ ...common, entryPoints: [join(root, 'src/frame.ts')], format: 'iife' })
const frameJs = frame.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
for (const name of ['worker-python', 'worker-js']) {
  await esbuild.build({ ...common, write: true, entryPoints: [join(root, `src/${name}.ts`)], format: 'esm', outfile: join(dist, `${name}.js`), loader: { '.py': 'text' } })
}

// The meta CSP repeats the header's restrictions and pins the inline script by hash,
// so the document stays locked down even if served without the header (README.md).
const scriptHash = createHash('sha256').update(frameJs).digest('base64')
const metaCsp = [
  "default-src 'none'",
  `script-src 'sha256-${scriptHash}' blob: 'unsafe-eval' 'wasm-unsafe-eval'`,
  'worker-src data:',
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')
const html = (await readFile(join(root, 'runner.html'), 'utf8'))
  .replace('__RUNNER_META_CSP__', metaCsp)
  .replace('__RUNNER_FRAME_SCRIPT__', () => frameJs)
await writeFile(join(dist, 'runner.html'), html)

// ---- Pyodide core
for (const f of ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip']) {
  await copyFile(join(pyodideDir, f), join(dist, 'pyodide', f))
}

// ---- packages: closure over dependencies, verified against the lock
const lock = JSON.parse(await readFile(join(pyodideDir, 'pyodide-lock.json'), 'utf8'))
const byImport = new Map()
for (const [name, p] of Object.entries(lock.packages)) for (const imp of p.imports) byImport.set(imp, name)
const selected = new Set()
const visit = (n) => {
  const name = lock.packages[n] ? n : byImport.get(n)
  if (!name) throw new Error(`unknown Pyodide package: ${n}`)
  if (selected.has(name)) return
  selected.add(name)
  for (const d of lock.packages[name].depends) visit(d)
}
wanted.forEach(visit)
await mkdir(cacheDir, { recursive: true })
for (const name of selected) {
  const { file_name: file, sha256: want } = lock.packages[name]
  const cached = join(cacheDir, file)
  let buf = await readFile(cached).catch(() => null)
  if (!buf) {
    const url = `https://cdn.jsdelivr.net/pyodide/v${pyodideVersion}/full/${file}`
    console.log(`downloading ${url}`)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
    buf = Buffer.from(await res.arrayBuffer())
  }
  if (sha256(buf) !== want) throw new Error(`${file}: sha256 mismatch with pyodide-lock.json`)
  await writeFile(cached, buf)
  await writeFile(join(dist, 'pyodide', file), buf)
}
// Only bundled packages go in the served lock, so Pyodide never tries to fetch one we do not host.
const servedLock = { ...lock, packages: Object.fromEntries([...selected].sort().map((n) => [n, lock.packages[n]])) }
await writeFile(join(dist, 'pyodide', 'pyodide-lock.json'), JSON.stringify(servedLock))

// ---- manifest
const files = []
const walk = async (dir) => {
  for (const name of (await readdir(dir)).sort()) {
    const full = join(dir, name)
    if ((await stat(full)).isDirectory()) { await walk(full); continue }
    const rel = relative(dist, full).split('\\').join('/')
    if (rel === 'runner.html') continue
    const buf = await readFile(full)
    files.push({ path: rel, size: buf.length, sha256: sha256(buf) })
  }
}
await walk(dist)
const build = sha256(files.map((f) => f.sha256).join('') + scriptHash).slice(0, 16)
const manifest = { build, pyodideVersion, sucraseVersion, pythonPackages: [...selected].sort(), files }
await writeFile(join(dist, 'manifest.json'), JSON.stringify(manifest, null, 1))

// ---- report
const kb = (n) => `${(n / 1024).toFixed(0).padStart(7)} KB`
const total = (pred) => files.filter(pred).reduce((s, f) => s + f.size, 0)
console.log(`runner build ${build}: pyodide ${pyodideVersion}, sucrase ${sucraseVersion}, packages [${manifest.pythonPackages.join(', ')}]`)
console.log(`  runner.html (inline frame script) ${kb(Buffer.byteLength(html))}`)
for (const f of files) console.log(`  ${f.path.padEnd(64)} ${kb(f.size)}`)
const core = ['pyodide/pyodide.mjs', 'pyodide/pyodide.asm.mjs', 'pyodide/pyodide.asm.wasm', 'pyodide/python_stdlib.zip', 'pyodide/pyodide-lock.json', 'worker-python.js']
console.log(`  Python first-run download (core): ${kb(total((f) => core.includes(f.path)))}`)
console.log(`  JavaScript first-run download:    ${kb(total((f) => f.path === 'worker-js.js'))}`)
console.log(`  total dist:                       ${kb(total(() => true) + Buffer.byteLength(html))}`)
