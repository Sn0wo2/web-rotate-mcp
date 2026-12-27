FROM docker.io/library/node:lts-slim

ENV NODE_ENV=production

WORKDIR /app

COPY --chown=node:node package.json LICENSE ./
COPY --chown=node:node build/ ./build/

USER node

ENTRYPOINT ["node", "--enable-source-maps", "build/index.js"]
