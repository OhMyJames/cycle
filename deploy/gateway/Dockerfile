# syntax=docker/dockerfile:1.7

# Single-file bundle of @cycle/gateway running on oven/bun:1.4.4-slim as non-root uid 10001.
# Build from the repository root:
#   docker build -f deploy/gateway/Dockerfile -t cycle-gateway:local .

FROM oven/bun:1.4.4-slim AS builder
WORKDIR /src

# Copy workspace manifests first so dependency installation is cached across source edits.
COPY package.json bun.lock ./
COPY cloud/gateway/package.json ./cloud/gateway/package.json

# Resolve zod at the exact catalog version pinned in the root package.json (no devDependencies needed).
RUN ZOD_VERSION=$(bun -e 'const pkg = await Bun.file("package.json").json(); console.log(pkg.workspaces.catalog.zod);') \
    && mkdir -p /deps \
    && cd /deps \
    && printf '{"private":true,"dependencies":{"zod":"%s"}}\n' "$ZOD_VERSION" > package.json \
    && bun install --production --ignore-scripts

COPY cloud/gateway/src ./cloud/gateway/src

RUN NODE_PATH=/deps/node_modules bun build /src/cloud/gateway/src/main.ts \
    --target=bun \
    --outfile=/out/main.js

FROM oven/bun:1.4.4-slim AS runtime
WORKDIR /app

# Match infra-sgp's non-root container uid/gid convention (10001:10001).
RUN groupadd --gid 10001 cycle \
    && useradd --uid 10001 --gid 10001 --home-dir /app --shell /usr/sbin/nologin --no-create-home cycle \
    && mkdir -p /data \
    && chown 10001:10001 /app /data

COPY --from=builder --chown=10001:10001 /out/main.js /app/main.js

ENV NODE_ENV=production \
    CYCLE_GATEWAY_HOST=0.0.0.0 \
    CYCLE_GATEWAY_PORT=8787 \
    CYCLE_GATEWAY_DATA_DIR=/data

EXPOSE 8787
USER 10001:10001

ENTRYPOINT ["bun", "/app/main.js"]
