FROM node:22-slim

LABEL org.opencontainers.image.title="Comic Renamer" \
      org.opencontainers.image.description="Comic book renamer with Web UI, Android remote API, and local comics.org GCD SQLite support for Unraid" \
      org.opencontainers.image.source="https://github.com/drew121176-lfetterolf/comic-renamer" \
      org.opencontainers.image.version="1.1.6"

RUN apt-get update && apt-get install -y --no-install-recommends \
    p7zip-full \
    libarchive-tools \
    unzip \
    tar \
    gosu \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
COPY src/ ./src/
COPY public/ ./public/
COPY entrypoint.sh /entrypoint.sh

RUN chmod +x /entrypoint.sh && mkdir -p /comics /config

ENV PORT=8787 \
    HOST=0.0.0.0 \
    COMICS_ROOT=/comics \
    CONFIG_DIR=/config \
    PUID=99 \
    PGID=100 \
    UMASK=000 \
    NODE_ENV=production

EXPOSE 8787
VOLUME ["/comics", "/config"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/entrypoint.sh"]
