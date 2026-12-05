/**
 * LTI 1.1 launch simulator: produce a signed basic-lti-launch-request like
 * Canvas would send, for end-to-end launch testing without Canvas student
 * credentials. Usage: tsx scripts/lti-sim.mts '{"user_id":"sim1","roles":"Learner","custom_canvas_assignment_id":"101"}'
 */
import 'dotenv/config'
import crypto from 'node:crypto'

const KEY = process.env.LTI_CONSUMER_KEY!
const SECRET = process.env.LTI_SHARED_SECRET!
const URL = process.env.LTI_LAUNCH_URL!

const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!*'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

const overrides = JSON.parse(process.argv[2] ?? '{}') as Record<string, string>
const params: Record<string, string> = {
  lti_message_type: 'basic-lti-launch-request',
  lti_version: 'LTI-1p0',
  oauth_consumer_key: KEY,
  oauth_nonce: crypto.randomBytes(8).toString('hex'),
  oauth_signature_method: 'HMAC-SHA1',
  oauth_timestamp: String(Math.floor(Date.now() / 1000)),
  oauth_version: '1.0',
  resource_link_id: overrides.resource_link_id ?? 'sim-rl-' + (overrides.custom_canvas_assignment_id ?? 'nav'),
  context_id: 'sim-context-1',
  context_title: 'DEV-Sandbox',
  custom_canvas_course_id: '1',
  ...overrides,
}
const norm = Object.keys(params).sort().map((k) => `${enc(k)}=${enc(params[k])}`).join('&')
const baseString = `POST&${enc(URL)}&${enc(norm)}`
params.oauth_signature = crypto.createHmac('sha1', `${enc(SECRET)}&`).update(baseString).digest('base64')
console.log(JSON.stringify({ url: URL, params }))
