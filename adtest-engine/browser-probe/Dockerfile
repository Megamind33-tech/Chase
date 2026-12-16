# Browser-probe runner: Node (Playwright + Crawlee) + Python (mitmproxy) + Chromium.
# Build from the adtest-engine/ directory:  docker build -f browser-probe/Dockerfile -t adtest-browser-probe browser-probe
FROM node:22-bookworm-slim

# System deps: Python for mitmproxy, plus the libraries Chromium needs.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-venv ca-certificates gosu \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 \
      libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Playwright Chromium (matches the pinned playwright version in package.json).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx playwright install chromium

# mitmproxy in a venv (pinned in requirements.txt).
COPY requirements.txt ./
# mitmproxy 12 needs Python >=3.12 but Debian bookworm ships 3.11, so uv fetches a 3.12 interpreter
# into /opt/python (world-readable, since the runner drops to a non-root user below).
ENV UV_PYTHON_INSTALL_DIR=/opt/python
RUN python3 -m venv /opt/uv && /opt/uv/bin/pip install --no-cache-dir uv \
 && /opt/uv/bin/uv venv --python 3.12 .venv \
 && /opt/uv/bin/uv pip install --python .venv/bin/python --no-cache -r requirements.txt \
 && rm -rf /opt/uv /root/.cache
ENV MITMDUMP=/app/.venv/bin/mitmdump

COPY . .

# Non-root. Persistent per-link browser profiles live under /app/.profiles (mount a volume to keep them).
RUN useradd -m probe && mkdir -p /app/.profiles /app/.mitmproxy && chown -R probe /app
USER root

# The Fly volume masks the image's pre-created directory. Repair ownership at boot, then drop privileges.
# Control plane + auth come from the environment:
#   CONTROL_PLANE_URL, RUNNER_TOKEN, RUNNER_REGION
ENV RUNNER_REGION=unspecified
CMD ["sh", "-c", "mkdir -p /app/.profiles /app/.mitmproxy && chown -R probe:probe /app/.profiles /app/.mitmproxy && exec gosu probe node probe.mjs worker"]
