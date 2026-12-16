#!/usr/bin/env bash
# Проверка задеплоенного воркера.
# Использование: ./test.sh <WORKER_URL> <BOT_TOKEN> [SECRET]
set -euo pipefail

URL="${1:?Укажи URL воркера, например https://nim-tg-bot.xxx.workers.dev}"
TOKEN="${2:?Укажи токен бота}"
SECRET="${3:-}"

echo "== GET $URL =="
curl -s -m 20 "$URL/" ; echo

echo "== setWebhook =="
if [ -n "$SECRET" ]; then
  curl -s -m 20 "https://api.telegram.org/bot$TOKEN/setWebhook" \
    -d "url=$URL/" -d "allowed_updates=[\"message\",\"edited_message\"]" -d "secret_token=$SECRET"; echo
else
  curl -s -m 20 "https://api.telegram.org/bot$TOKEN/setWebhook" \
    -d "url=$URL/" -d "allowed_updates=[\"message\",\"edited_message\"]"; echo
fi

echo "== getWebhookInfo =="
curl -s -m 20 "https://api.telegram.org/bot$TOKEN/getWebhookInfo"; echo
