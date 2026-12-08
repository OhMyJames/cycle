# syntax=docker/dockerfile:1.7

# Single-file bundle of @cycle/gateway (with embedded @cycle/loop control plane, CYC-595)
# running on oven/bun:1.4.4-slim as non-root uid 10001.
# Build from the repository root:
#   docker build -f deploy/gateway/Dockerfile -t cycle-gateway:local .

FROM oven/bun:1.4.4-slim AS builder
WORKDIR /src

# Copy workspace manifests first so dependency installation is cached across source edits.
COPY package.json bun.lock ./
COPY cloud/gateway/package.json ./cloud/gateway/package.json
COPY cloud/loop/package.json ./cloud/loop/package.json
COPY packages/client/package.json ./packages/client/package.json
COPY packages/protocol/package.json ./packages/protocol/package.json

# Resolve runtime external deps (zod, @agentclientprotocol/sdk) at the exact catalog versions pinned in
# the root package.json, and link workspace packages (@cycle/loop, @cycle/client, @cycle/protocol).
RUN mkdir -p /deps \
    && bun -e 'const c=(await Bun.file("package.json").json()).workspaces.catalog; await Bun.write("/deps/package.json", JSON.stringify({private:true,dependencies:{zod:c.zod,"@agentclientprotocol/sdk":c["@agentclientprotocol/sdk"]}})+"\n");' \
    && cd /deps \
    && bun install --production --ignore-scripts \
    && mkdir -p /deps/node_modules/@cycle \
    && ln -s /src/cloud/loop /deps/node_modules/@cycle/loop \
    && ln -s /src/packages/client /deps/node_modules/@cycle/client \
    && ln -s /src/packages/protocol /deps/node_modules/@cycle/protocol \
    && ln -s /deps/node_modules /src/node_modules

COPY cloud/gateway/src ./cloud/gateway/src
COPY cloud/loop/src ./cloud/loop/src
COPY cloud/loop/roles ./cloud/loop/roles
COPY packages/client/src ./packages/client/src
COPY packages/protocol/src ./packages/protocol/src
# cloud/loop/src/planning.ts reads the integration suite names from here.
COPY scripts/integration-suites.ts ./scripts/integration-suites.ts

# Bare imports resolve by walking up to /src/node_modules: with NODE_PATH, bun build did not resolve package subpath
# exports or the linked workspace packages.
RUN bun build /src/cloud/gateway/src/main.ts \
    --target=bun \
    --outfile=/out/dist/main.js

FROM oven/bun:1.4.4-slim AS web-builder
WORKDIR /src

# Copy only the manifests needed by @cycle/web and its workspace dependencies so dependency
# installation stays cached across source edits and skips unrelated desktop/daemon packages.
COPY package.json bun.lock tsconfig.json tsconfig.base.json ./
COPY apps/web/package.json ./apps/web/package.json
COPY packages/ui/package.json ./packages/ui/package.json
COPY packages/analytics/package.json ./packages/analytics/package.json
COPY packages/protocol/package.json ./packages/protocol/package.json

RUN bun install --frozen-lockfile --ignore-scripts --filter @cycle/web

COPY apps/web/scripts ./apps/web/scripts
COPY apps/web/src ./apps/web/src
COPY packages/ui/scripts ./packages/ui/scripts
COPY packages/ui/src ./packages/ui/src
COPY packages/analytics/src ./packages/analytics/src
COPY packages/protocol/src ./packages/protocol/src

RUN bun run --cwd apps/web build

FROM oven/bun:1.4.4-slim AS runtime
WORKDIR /app

# Install git, GitHub CLI (gh), CA certificates, and SSH client required by the embedded Loop control plane
# (delivery.git bare-repo sync, gh PR/CI/review API calls, and HTTPS/SSH forge remotes).
RUN apt-get update \
    && apt-get install -y --no-install-recommends git gh ca-certificates openssh-client \
    && rm -rf /var/lib/apt/lists/*

# Match infra-sgp's non-root container uid/gid convention (10001:10001).
RUN groupadd --gid 10001 cycle \
    && useradd --uid 10001 --gid 10001 --home-dir /app --shell /usr/sbin/nologin --no-create-home cycle \
    && mkdir -p /app/dist /app/roles /app/web /data \
    && chown -R 10001:10001 /app /data

# Place main.js under /app/dist/ and built-in roles under /app/roles/ so cloud/loop/src/roles.ts
# resolves `new URL("../roles/<id>.md", import.meta.url)` cleanly inside /app.
COPY --from=builder --chown=10001:10001 /out/dist/main.js /app/dist/main.js
COPY --from=builder --chown=10001:10001 /src/cloud/loop/roles/*.md /app/roles/
COPY --from=web-builder --chown=10001:10001 /src/apps/web/dist/ /app/web/

ENV NODE_ENV=production \
    CYCLE_GATEWAY_HOST=0.0.0.0 \
    CYCLE_GATEWAY_PORT=8787 \
    CYCLE_GATEWAY_DATA_DIR=/data \
    CYCLE_GATEWAY_WEB_APP_DIR=/app/web

EXPOSE 8787
USER 10001:10001

ENTRYPOINT ["bun", "/app/dist/main.js"]
