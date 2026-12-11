# Supervisor may supply BUILD_FROM. Both stages require the Debian Node image.
FROM docker.io/library/node:22-bookworm-slim AS packages
WORKDIR /packages
RUN --mount=type=bind,source=package.json,target=/packages/package.json \
    --mount=type=bind,source=package-lock.json,target=/packages/package-lock.json \
    npm ci --ignore-scripts --no-audit --no-fund

FROM docker.io/library/node:22-bookworm-slim
WORKDIR /app
RUN --mount=type=bind,from=packages,source=/packages/node_modules,target=/packages \
    --mount=type=bind,source=.,target=/source \
    apt-get update && apt-get install -y --no-install-recommends \
      bash build-essential ca-certificates curl git gosu jq procps python3 python3-venv ripgrep unzip \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10500 codex && useradd -u 10500 -g codex -d /data/private/home -M -s /bin/bash codex \
    && install -d -m 0700 /run/codex-shared /run/codex-shared/share \
    && install -d /app/web /app/node_modules /opt/codex-bundled/node_modules/.bin \
    && cp -a /packages/@openai /opt/codex-bundled/node_modules/ \
    && cp -a /packages/ws /app/node_modules/ \
    && ln -s ../@openai/codex/bin/codex.js /opt/codex-bundled/node_modules/.bin/codex \
    && install /packages/@xterm/xterm/lib/xterm.js /packages/@xterm/xterm/css/xterm.css /app/web/ \
    && install /packages/@xterm/xterm/LICENSE /app/xterm.LICENSE \
    && install /source/*.mjs /source/terminal.py /source/entrypoint.sh /app/ \
    && install /source/web/* /app/web/
ENV NODE_ENV=production
ENTRYPOINT ["/bin/sh", "/app/entrypoint.sh"]
