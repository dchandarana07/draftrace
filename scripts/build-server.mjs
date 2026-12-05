// Bundle the API server for production: one ESM file per entry, our own
// code (server/ + the src/ engine modules it shares with the SPA) inlined,
// node_modules left external so the runtime image installs only production
// dependencies and runs plain `node` — no tsx, no TypeScript, no drizzle-kit
// in the container.
import { build } from 'esbuild'

// The bundle is the production server, so it runs in production mode unless
// someone explicitly sets NODE_ENV (e.g. NODE_ENV=development); an empty
// NODE_ENV (a bare `NODE_ENV=` line in .env, or `-e NODE_ENV=`) counts as
// unset, so it too gives production. Every guard
// keys on NODE_ENV === 'production': dev-login, the COOKIE_SECRET fallback and
// the public dev LTI secret exist only under `npm run dev` (tsx), never in a
// bundle started with plain `npm start` on a VM that left NODE_ENV unset.
// The banner runs before any of our inlined code (external packages are
// imported first, so a NODE_ENV from .env via dotenv still wins).
const NODE_ENV_BANNER = "process.env.NODE_ENV ||= 'production';"

// BUILD_SERVER_OUTDIR: build somewhere else (tests); default dist-server.
const outdir = process.env.BUILD_SERVER_OUTDIR || 'dist-server'

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  packages: 'external',
  sourcemap: true,
  legalComments: 'none',
  logLevel: 'info',
  banner: { js: NODE_ENV_BANNER },
}

await build({ ...shared, entryPoints: ['server/index.ts'], outfile: `${outdir}/index.mjs` })
await build({ ...shared, entryPoints: ['server/migrate.ts'], outfile: `${outdir}/migrate.mjs` })
await build({ ...shared, entryPoints: ['server/lib/heavyWorker.ts'], outfile: `${outdir}/heavy-worker.mjs` })
