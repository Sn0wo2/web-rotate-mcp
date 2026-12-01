FROM oven/bun:1-alpine AS deps

WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --production

FROM node:24-alpine

ENV NODE_ENV=production

WORKDIR /app

COPY --chown=node:node package.json LICENSE ./
COPY --from=deps --chown=node:node /app/node_modules/ ./node_modules/
COPY --chown=node:node build/ ./build/

USER node

ENTRYPOINT ["node", "build/index.js"]
