/**
 * An empty COOKIE_SECRET (what `COOKIE_SECRET=` in a copied .env gives) must
 * behave like an unset one: development falls back to the insecure dev
 * secret, production refuses to start. With `??` the empty string reached
 * cookie-parser, which then cannot sign cookies, so every sign-in in
 * development answered 500.
 */
import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import cookieParser from 'cookie-parser'

const ROOT = join(__dirname, '..')

describe('an empty COOKIE_SECRET', () => {
  it('falls back to the development secret exactly as an unset one does', async () => {
    const src = await readFile(join(ROOT, 'server/index.ts'), 'utf8')
    expect(src).toContain("app.use(cookieParser(COOKIE_SECRET || 'dev-fallback'))")
    // The production guard treats empty and unset alike.
    expect(src).toMatch(/if \(!COOKIE_SECRET\) \{\s*if \(PROD\) \{/)
  })

  it('would leave cookie-parser unable to sign a cookie (why the fallback must cover it)', async () => {
    const signedCookieStatus = async (secret: string) => {
      const app = express()
      app.use(cookieParser(secret))
      app.get('/', (_req, res) => {
        try {
          res.cookie('uid', 'x', { signed: true })
          res.sendStatus(200)
        } catch {
          res.sendStatus(500)
        }
      })
      const server = createServer(app).listen(0, '127.0.0.1')
      await new Promise((r) => server.once('listening', r))
      try {
        const { port } = server.address() as AddressInfo
        return (await fetch(`http://127.0.0.1:${port}/`)).status
      } finally {
        server.close()
      }
    }
    // The expression server/index.ts passes to cookie-parser, applied to an empty value.
    const withFallback = (secret: string | undefined) => secret || 'dev-fallback'
    expect(await signedCookieStatus('')).toBe(500)
    expect(await signedCookieStatus(withFallback(''))).toBe(200)
  })

  it('still stops the server from starting in production', async () => {
    const child = spawn(join(ROOT, 'node_modules/.bin/tsx'), [join(ROOT, 'server/index.ts')], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH ?? '',
        // No .env: the test must not depend on (or read) a developer's settings.
        DOTENV_CONFIG_PATH: join(ROOT, 'test', 'no-such-env-file'),
        NODE_ENV: 'production',
        COOKIE_SECRET: '',
        // Never connected to: the server stops before it listens.
        DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:9/none',
        PORT: '0',
        DISABLE_SWEEPER: '1',
        HEAVY_WORKER: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (d) => { output += String(d) })
    child.stderr.on('data', (d) => { output += String(d) })
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null) }, 30_000)
      child.on('exit', (c) => { clearTimeout(timer); resolve(c) })
    })
    expect(code, output.slice(-2000)).not.toBe(0)
    expect(code, 'the server kept running').not.toBeNull()
    expect(output).toContain('COOKIE_SECRET is required in production')
  }, 40_000)
})
