# Imadia as a server in a container: open http://localhost:10000 in a browser on this computer.
#   docker compose up -d          (see compose.yaml and README › Docker)
# Includes FFmpeg, yt-dlp and a headless Chromium for the page scanner. Runs as a normal user.
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
# Electron is only needed for the desktop app (a dev dependency), so it isn't installed here.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# The page scanner's browser (Playwright's headless Chromium) and the libraries it needs.
RUN node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/*

# yt-dlp's standalone build for this processor, checked against its release's checksums.
# Owned by the app's user so it can update itself (sites change often).
ARG TARGETARCH
RUN set -eu; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) f=yt-dlp_linux ;; arm64) f=yt-dlp_linux_aarch64 ;; *) echo "unsupported: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    base=https://github.com/yt-dlp/yt-dlp/releases/latest/download; \
    mkdir -p /opt/yt-dlp; cd /opt/yt-dlp; \
    node -e "const [u,o]=process.argv.slice(1);fetch(u).then(r=>{if(!r.ok)throw new Error(u+' '+r.status);return r.arrayBuffer()}).then(b=>require('fs').writeFileSync(o,Buffer.from(b)))" "$base/$f" "$f"; \
    node -e "const [u,o]=process.argv.slice(1);fetch(u).then(r=>{if(!r.ok)throw new Error(u+' '+r.status);return r.text()}).then(t=>require('fs').writeFileSync(o,t))" "$base/SHA2-256SUMS" SUMS; \
    grep " $f\$" SUMS | sha256sum -c -; \
    mv "$f" yt-dlp; rm SUMS; chmod 755 yt-dlp; chown -R node:node /opt/yt-dlp

COPY server.js ./
COPY api ./api
COPY lib ./lib
COPY public ./public

RUN mkdir -p /data && chown node:node /data
USER node

ENV HOST=0.0.0.0 \
    IMADIA_CONTAINER=1 \
    PORT=10000 \
    DATA_DIR=/data \
    YTDLP_PATH=/opt/yt-dlp/yt-dlp \
    YTDLP_SELF_UPDATE=1
VOLUME /data
EXPOSE 10000

HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://localhost:'+process.env.PORT+'/').then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"

CMD ["node", "server.js"]
