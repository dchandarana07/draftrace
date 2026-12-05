/**
 * Tiny local reverse proxy that rewrites the Host header — lets a browser
 * reach a name-based virtual host (the demo hostname) on a raw-IP rehearsal
 * box without DNS: `npx tsx scripts/sim/hostproxy.ts 8090 127.0.0.1:8088 demo.localtest`
 * then browse http://localhost:8090.
 *
 * Purpose and target: a helper for running the simulators (which evaluate
 * DraftTrace's recording and typing-rhythm indicators) against a deployment
 * you operate on this machine. The upstream is plain http, so it must be a
 * loopback address (localhost, 127.0.0.1, [::1], *.localhost); any other
 * upstream is refused, with or without DRAFTTRACE_SIM_ALLOW_REMOTE=1, so the
 * proxy cannot be used to relabel a remote host as localhost.
 */
import http from 'node:http'
import { requireSimTarget } from './targetGuard'
const [port, target, host] = process.argv.slice(2)
if (!port || !target || !host) { console.error('usage: hostproxy.ts <listenPort> <targetHost:port> <HostHeader>'); process.exit(2) }
// Before listening or forwarding anything. The proxy connects to the host and
// port of the URL the guard checked (never to a re-split of the raw argument),
// and the argument must be a bare host:port.
const upstream = requireSimTarget(`http://${target}`)
if (upstream.username || upstream.password || upstream.search || upstream.hash || upstream.pathname !== '/') {
  console.error('hostproxy: <targetHost:port> must be a bare host and port, e.g. 127.0.0.1:8088'); process.exit(2)
}
const tHost = upstream.hostname.replace(/^\[|\]$/g, '')
const tPort = upstream.port || '80'
http.createServer((req, res) => {
  const up = http.request({ host: tHost, port: Number(tPort), method: req.method, path: req.url, headers: { ...req.headers, host } }, (ur) => {
    res.writeHead(ur.statusCode ?? 502, ur.headers)
    ur.pipe(res)
  })
  up.on('error', () => { res.writeHead(502); res.end('proxy error') })
  req.pipe(up)
}).listen(Number(port), () => console.log(`hostproxy: http://localhost:${port} → ${target} (Host: ${host})`))
