# Runner image: unmodified upstream k6 (built from the pinned submodule) + Node runner + Chromium.
# Build from the adtest-engine/ directory:  docker build -f runner/Dockerfile -t adtest-runner .
FROM golang:1.26-bookworm AS k6
WORKDIR /src
COPY upstream/k6/ .
RUN CGO_ENABLED=0 go build -trimpath -o /k6 .

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates python3 python3-venv && rm -rf /var/lib/apt/lists/*
COPY --from=k6 /k6 /usr/local/bin/k6
WORKDIR /app
COPY runner/requirements.txt ./requirements.txt
ENV UV_PYTHON_INSTALL_DIR=/opt/python
RUN python3 -m venv /opt/uv && /opt/uv/bin/pip install --no-cache-dir uv \
 && /opt/uv/bin/uv venv --python 3.12 .venv \
 && /opt/uv/bin/uv pip install --python .venv/bin/python --no-cache -r requirements.txt \
 && rm -rf /opt/uv /root/.cache
COPY runner/ ./
ENV K6_BIN=/usr/local/bin/k6 K6_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium K6_BROWSER_ARGS=no-sandbox,disable-dev-shm-usage MITMDUMP=/app/.venv/bin/mitmdump
RUN mkdir -p /app/.mitmproxy && chown -R node:node /app
USER node
CMD ["node", "runner.mjs"]
