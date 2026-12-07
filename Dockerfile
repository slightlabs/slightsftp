# SLightSFTP headless server: web admin GUI + SFTP / FTP listeners
# docker run -d -p 3000:3000 -p 2222:2222 -v slightsftp:/data ghcr.io/slightlabs/slightsftp

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY vendor ./vendor
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY assets ./assets
COPY tools/copy-static.js ./tools/
RUN npm run build

# Production dependencies, with ssh2's native crypto binding compiled: it
# doubles SFTP throughput over ssh2's JavaScript/WebAssembly fallback.
# Install scripts stay off for every other package; CI_CHECK_FAIL makes the
# build fail instead of silently shipping the slow fallback.
FROM node:24-bookworm-slim AS deps
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY vendor ./vendor
RUN npm ci --omit=dev --ignore-scripts \
 && CI_CHECK_FAIL=ssh2 npm rebuild ssh2 \
 && node -e "if (!require('ssh2/lib/protocol/crypto.js').bindingAvailable) process.exit(1)"

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    WEB_PORT=3000 \
    SLIGHTSFTP_CERT_DIR=/data \
    FTP_PASV_MIN=30000 \
    FTP_PASV_MAX=30009
WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/assets ./assets

# config.db, keys, certificates and the recycle bin live in /data;
# mount the folders you want to share (e.g. -v /srv/files:/files)
RUN mkdir -p /data && chown node:node /data
USER node
WORKDIR /data
VOLUME ["/data"]

EXPOSE 3000 2222 2121 30000-30009
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "/app/dist/healthcheck.js"]
CMD ["node", "/app/dist/web-only.js"]
