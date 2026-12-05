/**
 * Target guard for the simulators (scripts/sim) and the load / end-to-end
 * harnesses (scripts/stress).
 *
 * Those tools exist to evaluate DraftTrace's own recording and typing-rhythm
 * indicators against synthetic typists, and to load-test a deployment, so
 * they must only ever be pointed at a deployment you operate. By default
 * they therefore accept a loopback target only (localhost, 127.0.0.1, [::1],
 * or a name ending in .localhost, over http or https). Any other host needs
 * the explicit opt-in DRAFTTRACE_SIM_ALLOW_REMOTE=1, and must then be https.
 *
 * Importing this module has no side effects and it has no dependencies.
 * scripts/stress/pilot-load.js (k6, not Node) carries an equivalent inline
 * check; test/simTargetGuard.test.ts runs both against the same cases.
 */

export const ALLOW_REMOTE_ENV = 'DRAFTTRACE_SIM_ALLOW_REMOTE'

type Env = Record<string, string | undefined>

/** True for the hostname forms that always mean "this machine". */
export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.endsWith('.localhost')
}

function refusal(target: string, why: string): Error {
  return new Error(
    `Refusing to run against ${JSON.stringify(target)}: ${why}.\n` +
    `These scripts drive synthetic students at a DraftTrace deployment to evaluate its own recording and ` +
    `typing-rhythm indicators, or to load-test it. By default they only target this machine ` +
    `(localhost, 127.0.0.1, [::1] or *.localhost).\n` +
    `To target another host, set ${ALLOW_REMOTE_ENV}=1 and use an https:// address. ` +
    `Only ever target a deployment you operate.`,
  )
}

/**
 * Throws unless `target` is an http(s) URL on a loopback host, or the opt-in
 * DRAFTTRACE_SIM_ALLOW_REMOTE=1 is set and the URL is https. The decision is
 * made on the parsed hostname, never on the raw string, so userinfo tricks
 * (`http://localhost:x@other.example`) and look-alike names
 * (`localhost.other.example`) are treated as the remote hosts they are.
 * Returns the parsed URL.
 */
export function assertSimTarget(target: string, env: Env = process.env): URL {
  let url: URL
  try {
    url = new URL(String(target))
  } catch {
    throw refusal(String(target), 'it is not a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw refusal(target, 'the address must be http:// or https://')
  if (!url.hostname) throw refusal(target, 'the address has no host')
  if (isLoopbackHostname(url.hostname)) return url
  if (env[ALLOW_REMOTE_ENV] !== '1') throw refusal(target, `${url.hostname} is not a loopback host and ${ALLOW_REMOTE_ENV}=1 is not set`)
  if (url.protocol !== 'https:') throw refusal(target, `plain http to a non-loopback host (${url.hostname}) is not allowed even with ${ALLOW_REMOTE_ENV}=1`)
  return url
}

/**
 * For a script's top level: same rule as assertSimTarget, but prints the
 * message and exits with status 2 instead of throwing, so nothing else in the
 * script (no request, no browser launch) runs.
 */
export function requireSimTarget(target: string, env: Env = process.env): URL {
  try {
    return assertSimTarget(target, env)
  } catch (e) {
    console.error((e as Error).message)
    process.exit(2)
  }
}
