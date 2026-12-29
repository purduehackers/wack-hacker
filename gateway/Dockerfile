FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY gateway ./gateway
COPY shared ./shared
COPY agent/lib ./agent/lib
COPY agent/instructions/soul.md ./agent/instructions/soul.md
RUN mkdir -p /dist/node_modules && cp -a node_modules/sharp node_modules/@img node_modules/detect-libc node_modules/semver /dist/node_modules/
RUN bun build --target=bun --external sharp --outdir=/dist gateway/index.ts

FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
RUN apk add --no-cache ffmpeg
COPY --from=build /dist /app
WORKDIR /app
USER bun
RUN bun -e 'require("sharp")'
CMD ["bun", "/app/index.js"]
