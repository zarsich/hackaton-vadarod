#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
env_file=${SALDO_ENV_FILE:-/opt/saldo/runtime.env}

exec 9>/run/lock/saldo-update.lock
flock -n 9

test -r "$env_file"
docker network inspect saldo-net >/dev/null
docker volume inspect saldo-data >/dev/null
test "$(docker inspect -f '{{.State.Running}}' saldo-stt)" = true
test "$(docker inspect -f '{{.State.Running}}' saldo)" = true
model_dir=$(docker inspect -f '{{range .Mounts}}{{if and (eq .Destination "/models") (not .RW)}}{{.Source}}{{end}}{{end}}' saldo-stt)
test -d "$model_dir"
sh "$root/stt/install-model.sh" "$model_dir"
docker build -t saldo:stt "$root"

previous=saldo-previous-$(docker inspect -f '{{slice .Id 0 12}}' saldo)
if docker container inspect "$previous" >/dev/null 2>&1; then
  printf 'Backup name already exists: %s\n' "$previous" >&2
  exit 1
fi

rollback() {
  if docker container inspect "$previous" >/dev/null 2>&1; then
    if docker container inspect saldo >/dev/null 2>&1; then
      docker rm -f saldo >/dev/null
    fi
    docker rename "$previous" saldo
  fi
  docker start saldo >/dev/null
}
trap rollback EXIT
trap 'exit 1' HUP INT TERM

docker stop saldo >/dev/null
docker rename saldo "$previous"
docker run -d --name saldo --network saldo-net --restart unless-stopped \
  --env-file "$env_file" -e SALDO_STT_URL=http://saldo-stt:8001 \
  --mount source=saldo-data,target=/app/.runtime \
  --memory=512m --cpus=1 --pids-limit=128 \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --log-opt max-size=10m --log-opt max-file=3 saldo:stt >/dev/null

docker exec saldo node -e '
  const {setTimeout: delay} = require("node:timers/promises");
  (async () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const [web, stt] = await Promise.all([
          fetch("http://127.0.0.1:4317/api/stt", {signal: AbortSignal.timeout(1000)}),
          fetch("http://saldo-stt:8001/health", {signal: AbortSignal.timeout(1000)})
        ]);
        if (web.ok && stt.ok && (await web.json()).enabled && (await stt.json()).ready) return;
      } catch {}
      await delay(1000);
    }
    process.exitCode = 1;
  })();
'
trap - EXIT HUP INT TERM
printf 'Saldo updated; previous container: %s\n' "$previous"
