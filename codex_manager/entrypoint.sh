#!/bin/sh
set -eu
umask 077
if [ -L /data/private ]; then
  echo "Refusing a symlink at the private data root." >&2
  exit 1
fi
install -d -m 0700 -o codex -g codex /data/private
chmod 0700 /run/codex-shared
if jq -e '.shared_storage == true' /data/options.json >/dev/null 2>&1; then
  chmod 0755 /run/codex-shared
fi
options=$(jq -c . /data/options.json)
if printf '%s\n' "$options" | jq -e '.expose_projects == true' >/dev/null; then
  if [ ! -d /config ] || [ -L /config ] || [ -L /config/workspaces ]; then
    echo "The Home Assistant app configuration mount is unavailable or unsafe." >&2
    exit 1
  fi
  install -d -m 0755 -o codex -g codex /config/workspaces
fi
# Give children a small, explicit environment. Supervisor credentials stay outside it.
exec gosu codex env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/data/private/home \
  CODEX_HOME=/data/private/home/.codex LANG=C.UTF-8 NODE_ENV=production \
  node /app/server.mjs "$options"
