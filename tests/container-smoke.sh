#!/bin/sh
set -eu
image=$1
docker run --rm --init --network none -i --entrypoint /bin/sh "$image" -s <<'CONTAINER'
set -eu
mkdir -p /data
printf '%s\n' '{"auto_cli_updates":false,"remote_control_startup":false}' > /data/options.json
/app/entrypoint.sh &
manager_pid=$!
trap 'kill "$manager_pid" 2>/dev/null || true; wait "$manager_pid" || true' EXIT
for i in $(seq 1 30); do
  if curl -fsS http://localhost:8099/health >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS http://localhost:8099/health
test "$(curl -sS -o /dev/null -w '%{http_code}' http://localhost:8099/api/status)" = 403
test "$(stat -c '%a' /data/private)" = 700
git --version
python3 --version
node --version
npm --version

gosu codex env -i HOME=/data/private/smoke/home CODEX_HOME=/data/private/smoke/home/.codex \
  PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { Manager, options } from '/app/manager.mjs';

process.umask(0o077);
const manager = new Manager('/data/private/smoke', options({ remote_control_startup: false }));
await manager.init();
assert.equal(manager.state.cli, '0.177.1');
await manager.validate(manager.prefix, manager.state.cli);
assert.equal(await manager.auth(), 'Signed out');
await manager.command(['app-server', 'daemon', 'start']);
try {
  await manager.daemonStatus();
  assert.equal(manager.state.health, 'Healthy');
  assert.equal(manager.state.running, '0.177.1');
  assert.equal(manager.state.managed, '0.177.1');
  assert.equal(manager.state.remote, 'disabled');
} finally {
  await manager.stop();
}
assert.equal(manager.state.health, 'Stopped');
NODE
CONTAINER
