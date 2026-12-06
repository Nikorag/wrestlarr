# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vitest.config.ts ./
COPY scripts ./scripts
COPY server ./server
COPY web ./web
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
ARG VERSION=0.1.0
ENV NODE_ENV=production \
    WRESTLARR_VERSION=${VERSION} \
    WRESTLARR_CONFIG_DIR=/config \
    WRESTLARR_WEB_DIR=/app/dist/web \
    WRESTLARR_MIGRATIONS_DIR=/app/dist/migrations \
    WRESTLARR_PORT=6767
WORKDIR /app
RUN apk add --no-cache tini && mkdir -p /config && chown node:node /config
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/package.json ./package.json
# Runs unprivileged by default. Override with `user: "PUID:PGID"` in compose so files you import are owned by your media user.
USER node
VOLUME ["/config"]
EXPOSE 6767
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:${WRESTLARR_PORT}/ping >/dev/null || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server/index.js"]
