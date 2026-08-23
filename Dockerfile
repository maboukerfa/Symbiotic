# syntax=docker/dockerfile:1

# The app server is TypeScript run straight through Node's type stripping
# (`node server/index.ts`), which is unflagged from Node 22.18 — this image
# cannot go below that.
ARG NODE_VERSION=22.23.0
ARG PNPM_VERSION=11.22.0

FROM node:${NODE_VERSION}-bookworm-slim AS base
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV NEXT_TELEMETRY_DISABLED=1
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate
WORKDIR /app

# ── dependencies ────────────────────────────────────────────────────────────
FROM base AS deps
# better-sqlite3 is a native addon: it takes a prebuild where one matches the
# platform and compiles from source where none does. The toolchain that second
# path needs stays in this stage; only the built tree is carried forward.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
# pnpm-workspace.yaml carries the build allowlist. Without it better-sqlite3's
# install script is skipped and the addon is never built at all.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

# ── build ───────────────────────────────────────────────────────────────────
FROM deps AS build
# next-env.d.ts is deliberately absent: it is generated, git-ignored, and
# `next build` writes it here anyway. Copying it made the build depend on a
# file only a machine that had already run Next would have.
COPY tsconfig.json next.config.ts ./
COPY src ./src
COPY server ./server
# The webpack cache is half a gigabyte, and means nothing to a server that will
# only ever serve this one build.
RUN pnpm build && rm -rf .next/cache

# ── runtime ─────────────────────────────────────────────────────────────────
FROM base AS runtime

# Docker sets HOSTNAME to the container id, and the server reads it. Left alone,
# the app would announce and configure itself under that name.
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    DATABASE_PATH=/app/data/symbiotic.db \
    PLUGIN_DIR=/app/plugins

# Deliberately not pruned to production dependencies. Next reads next.config.ts
# when the server starts, and reading a TypeScript config takes the TypeScript
# compiler — without it the server exits trying to install one. `typescript` is
# a runtime dependency of this app in everything but how it is declared.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
# The server, and the `src/lib` modules it imports, are loaded as TypeScript at
# run time, so the sources ship rather than a compiled bundle.
COPY package.json next.config.ts tsconfig.json ./
COPY src ./src
COPY server ./server
# Seeds the plugin directory, so the image runs on its own. Bind-mount over it
# to keep plugins as files you edit on the host.
COPY plugins ./plugins

# `--chmod` rather than relying on the checkout: the exec bit does not survive a
# clone on every platform, and a non-executable entrypoint fails at run time.
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/entrypoint.sh

# The standalone case — `docker run` with no mount over /app/plugins — never
# reaches the entrypoint's adopt path, because the directory is already node's.
# Both of the others have to exist before anything mounts over them: Docker
# takes the ownership of a new named volume from the image underneath it.
RUN mkdir -p /app/data /app/.next/cache \
 && chown -R node:node /app/data /app/plugins /app/.next/cache

# No `USER node` here on purpose. The entrypoint starts as root so it can chown
# the container's own state to whichever uid owns the bind-mounted plugin
# directory, then drops to that uid for good before exec'ing the server. Pinning
# the user here instead would take that away and put the choice back on the host.
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
EXPOSE 3000

# `fetch` rather than curl, which a slim image does not carry.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/api/notes').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# Not `pnpm start`: node is PID 1 this way, so the SIGTERM that stops the
# container reaches the handler that flushes unwritten edits to SQLite. The
# entrypoint preserves that — `setpriv` execs rather than forking.
CMD ["node", "server/index.ts"]
