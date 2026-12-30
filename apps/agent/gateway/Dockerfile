FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS build
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY packages ./packages
COPY apps ./apps
RUN bun install --frozen-lockfile --production --ignore-scripts
RUN bun build --target=bun --outdir=/dist apps/agent/gateway/index.ts

FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
COPY --from=build /dist /app
WORKDIR /app
USER bun
CMD ["bun", "/app/index.js"]
