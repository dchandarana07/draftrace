# syntax=docker/dockerfile:1
# Single deployable container: the React SPA, the bundled API server, and the
# two static bundles coding assignments need (the workspace at /ide/ and the
# sandboxed runner at /code-runner/), served by plain `node`. Build stages
# carry every dev tool; the run stage carries only production dependencies,
# the bundled server, the built static files and the SQL migrations.
#
# The stages below mirror the root `npm run build` (build:app, then the ide and
# runner bundles, then brotli), split so BuildKit can cache and parallelise
# them. They run each package's own scripts directly rather than `npm run
# build`, which would `npm ci` again over the cached install layers.

# --- root dev dependencies --------------------------------------------------
FROM node:24-slim AS deps-dev
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

# --- the SPA and the bundled API server -------------------------------------
FROM deps-dev AS build
COPY . .
RUN npm run build:app        # typecheck (web + server) → vite build → esbuild server

# --- coding workspace (ide/) ------------------------------------------------
# Not a self-contained package: ide/src imports the app's src/lib/code/* and
# the runner's runner/src/client, and ide's `tsc --noEmit` resolves esbuild's
# types from the ROOT node_modules (ide/vite.config.ts sets
# `esbuild.minifySyntax`; ide does not depend on esbuild itself). So it builds
# inside the full tree, on top of the root install.
FROM deps-dev AS ide
WORKDIR /app/ide
COPY ide/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY . /app/
RUN npm run build            # tsc --noEmit → vite build → ide/dist

# --- sandboxed runner (runner/) ---------------------------------------------
# Needs network: Pyodide package wheels (numpy) are not in the npm package and
# are fetched from the official Pyodide CDN, then checked against the sha256 in
# pyodide-lock.json. The cache mount keeps them between local builds.
FROM node:24-slim AS runner
WORKDIR /app/runner
COPY runner/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY runner/ ./
RUN --mount=type=cache,target=/app/runner/.cache npm run build    # → runner/dist

# --- brotli copies of both bundles ------------------------------------------
FROM node:24-slim AS code
WORKDIR /app
COPY scripts/compress-code-static.mjs scripts/
COPY --from=ide /app/ide/dist ide/dist
COPY --from=runner /app/runner/dist runner/dist
RUN node scripts/compress-code-static.mjs

# --- runtime dependencies (production only) ---------------------------------
FROM node:24-slim AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# --- run stage ----------------------------------------------------------------
FROM node:24-slim AS run
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
# server/lib/codeStatic.ts serves these from <cwd>/ide/dist and <cwd>/runner/dist.
COPY --from=code /app/ide/dist ./ide/dist
COPY --from=code /app/runner/dist ./runner/dist
COPY drizzle ./drizzle
COPY package.json ./
# Never run as root inside the container.
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||8080)+'/api/readiness').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Migrate, then serve — and REFUSE to boot if migrations fail: an app running
# against a half-migrated schema passes /api/health while every real feature
# 500s. `exec` so node is PID 1 and receives SIGTERM for a graceful drain.
CMD ["sh", "-c", "node dist-server/migrate.mjs && exec node --enable-source-maps dist-server/index.mjs"]
