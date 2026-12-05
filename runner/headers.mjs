/** Response headers the app must send for files under the runner's URL base
 * (runner/dist mounted at /code-runner/). Used by the stand-in app in
 * test/server.mjs and meant to be used verbatim by the real Express server.
 *
 * Only runner.html needs anything special. Every other runner file is fetched
 * by the host page itself (same-origin, normal HTTP cache) and handed to the
 * frame over postMessage, so no CORS header and no CORP relaxation is needed:
 * helmet's defaults can stay as they are on those files.
 *
 * runner.html gets a CSP whose `sandbox allow-scripts` gives the document an
 * opaque origin even when it is opened directly or framed without the sandbox
 * attribute, and whose other directives take away all network access (the
 * frame and its workers never need the network). runner.html also carries the
 * same restrictions in a <meta> CSP that pins its inline script by hash.
 * Policies intersect, so the stricter of the two always applies.
 *
 * @param {string} relPath path below the runner base, e.g. "runner.html" or "pyodide/pyodide.asm.wasm"
 * @param {object} opts
 * @param {string} opts.frameAncestors the app's frame-ancestors source list, e.g. "'self' https://canvas.example.edu https://*.instructure.com"
 * @param {boolean} [opts.sandboxOnly] test only: send just `sandbox` + `frame-ancestors`, to measure what the opaque origin alone gives
 * @returns {Record<string,string>}
 */
export function runnerResponseHeaders(relPath, opts) {
  if (relPath === 'runner.html') {
    const policy = opts.sandboxOnly
      ? ['sandbox allow-scripts', `frame-ancestors ${opts.frameAncestors}`]
      : [
          'sandbox allow-scripts',
          "default-src 'none'",
          // 'unsafe-inline' here is narrowed by the meta CSP's script hash. blob: and the two
          // eval keywords are what the run workers need: they import their own code from blob:
          // URLs, Pyodide compiles WebAssembly, and the JavaScript runner evaluates student code.
          "script-src 'unsafe-inline' blob: 'unsafe-eval' 'wasm-unsafe-eval'",
          'worker-src data:',
          "connect-src 'none'",
          "base-uri 'none'",
          "form-action 'none'",
          `frame-ancestors ${opts.frameAncestors}`,
        ]
    return {
      'Content-Security-Policy': policy.join('; '),
      // runner.html is tiny and names no versioned assets; always revalidate it.
      'Cache-Control': 'no-cache',
      'Referrer-Policy': 'no-referrer',
    }
  }
  if (relPath === 'manifest.json') return { 'Cache-Control': 'no-cache' }
  // Everything else is requested as <file>?v=<build>, so it can be cached for a long time.
  return { 'Cache-Control': 'public, max-age=31536000, immutable' }
}
