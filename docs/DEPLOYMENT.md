# Saldo: Docker и серверная диктовка

Для нового локального развёртывания используйте `docker compose up --build`. Описанный ниже существующий серверный скрипт использует цель Dockerfile `standalone`, которая запускает веб-сервис и агент отдельными процессами в одном контейнере. Схема с двумя контейнерами и API для других приложений описаны в [AGENT_SERVICE.md](AGENT_SERVICE.md).

## Обычное обновление на сервере

Из актуального checkout ветки `v2`, с доступом к Docker:

```sh
sh deploy/update-web.sh
```

Скрипт проверяет контрольные суммы модели в текущем read-only монтировании `saldo-stt`, собирает и заменяет веб-контейнер `saldo`. Он использует существующие сеть `saldo-net`, том SQLite `saldo-data` и `/opt/saldo/runtime.env` для DeepSeek. Веса не скачиваются повторно, `saldo-stt` и Caddy продолжают работать. При провале проверки нового контейнера скрипт запускает предыдущий; при успехе предыдущий контейнер остаётся остановленным под именем `saldo-previous-…`.

## Установка STT на новом Linux-хосте

Из корня репозитория запустите установщик с правами записи в `/opt/saldo`. Для загрузки из [приватного релиза GitHub](https://github.com/zarsich/hackaton-vadarod/releases/tag/gigaam-v4-ctc-int8-b383b237) нужен `gh` с доступом к репозиторию. Если доступа к GitHub на хосте нет, установите те же проверяемые файлы из закреплённой ревизии Hugging Face.

```sh
sh stt/install-model.sh
# Альтернативный источник:
# sh stt/install-model.sh /opt/saldo/models/gigaam-v4-ctc-int8 upstream
```

Установщик проверяет SHA-256 перед размещением файлов. Если каталог уже существует и проходит проверку, скачивание пропускается; при несовпадении каталог остаётся нетронутым.

Один раз создайте сеть и поднимите STT:

```sh
docker network create saldo-net
docker build -t saldo-stt:gigaam-v4-int8 stt
docker run -d --name saldo-stt --network saldo-net --restart unless-stopped \
  --mount type=bind,source=/opt/saldo/models/gigaam-v4-ctc-int8,target=/models,readonly \
  --publish 127.0.0.1:8001:8001 --memory=2300m --cpus=1 --pids-limit=64 \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --log-opt max-size=10m --log-opt max-file=3 saldo-stt:gigaam-v4-int8
curl --fail --retry 12 --retry-delay 2 --retry-connrefused http://127.0.0.1:8001/health
```

Первый запуск веб-контейнера (файл `/opt/saldo/runtime.env` с настройками DeepSeek должен существовать, права `600`):

```sh
docker volume create saldo-data
docker build -t saldo:stt .
docker run -d --name saldo --network saldo-net --restart unless-stopped \
  --env-file /opt/saldo/runtime.env -e SALDO_STT_URL=http://saldo-stt:8001 \
  --mount source=saldo-data,target=/app/.runtime \
  --memory=512m --cpus=1 --pids-limit=128 \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --log-opt max-size=10m --log-opt max-file=3 saldo:stt
```

Прокси HTTPS в сети `saldo-net` должен направлять запросы на `saldo:4317`. Браузер обращается к `/api/stt` на том же домене; микрофон требует HTTPS или localhost. Порт STT опубликован только на loopback для проверки с сервера.
