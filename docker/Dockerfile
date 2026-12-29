FROM node:22-slim

ARG ENABLE_GPU=1

LABEL org.opencontainers.image.title="Comic Renamer" \
      org.opencontainers.image.description="Comic book renamer with Web UI, Android remote API, local comics.org GCD SQLite support, Visual Duplicate Detection, and CPU/NVIDIA GPU Cover OCR for Unraid" \
      org.opencontainers.image.source="https://github.com/drew121176-lfetterolf/comic-renamer" \
      org.opencontainers.image.version="1.3.2"

RUN (sed -i 's/Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources 2>/dev/null || true) \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
    p7zip-full \
    libarchive-tools \
    libvips-tools \
    unzip \
    tar \
    gosu \
    ca-certificates \
    tesseract-ocr \
    tesseract-ocr-eng \
    zbar-tools \
    python3 \
    python3-pip \
    python3-venv \
    python3-pil \
    libglib2.0-0 \
    libgl1 \
  && (apt-get install -y --no-install-recommends unrar || apt-get install -y --no-install-recommends unrar-free || true) \
  && rm -rf /var/lib/apt/lists/*

# Optional NVIDIA CUDA AI OCR (PyTorch 2.3.1 + cu121 explicitly supports Pascal sm_61 / Quadro P2000)
RUN if [ "${ENABLE_GPU}" = "1" ]; then \
    python3 -m venv /opt/ocr-venv \
    && /opt/ocr-venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/ocr-venv/bin/pip install --no-cache-dir \
      torch==2.3.1 torchvision==0.18.1 --index-url https://download.pytorch.org/whl/cu121 \
    && /opt/ocr-venv/bin/pip install --no-cache-dir easyocr opencv-python-headless pillow; \
  fi

WORKDIR /app

COPY package.json ./
COPY src/ ./src/
COPY public/ ./public/
COPY entrypoint.sh /entrypoint.sh

RUN chmod +x /entrypoint.sh && mkdir -p /comics /config /config/ocr-models

ENV PORT=8787 \
    HOST=0.0.0.0 \
    COMICS_ROOT=/comics \
    CONFIG_DIR=/config \
    PUID=99 \
    PGID=100 \
    UMASK=000 \
    NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=8192" \
    SCAN_WORKERS=8 \
    COVER_CACHE_MB=2560 \
    EASYOCR_MODULE_PATH=/config/ocr-models \
    OCR_PYTHON=/opt/ocr-venv/bin/python3

EXPOSE 8787
VOLUME ["/comics", "/config"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/entrypoint.sh"]
