# nim-tg-bot

Telegram-бот на **Cloudflare Workers**, который отвечает через **NVIDIA NIM** (OpenAI-совместимый API).

Модель захардкожена, выбора моделей в боте нет:

```
nvidia/nemotron-3.5-super-vl-120b-a12b
```

## Что умеет

- Отвечает на любые текстовые сообщения через NIM.
- В общении с пользователем бот представляется просто **нейросетью** — без упоминаний NVIDIA, названий моделей и технических подробностей.
- Помнит контекст диалога (последние 20 сообщений, в памяти изолята Worker'а).
- Команды: `/start`, `/help`, `/reset` (очистить контекст), `/model` (ответит «Я просто нейросеть 🙂»).
- Длинные ответы режет на части под лимит Telegram 4096.
- Опциональная проверка `secret_token` вебхука.

## Структура

```
src/index.js          — весь код воркера (fetch handler + вызов NIM + Telegram)
wrangler.toml         — конфиг Worker'а
test/local-test.mjs   — локальный тест логики (без сети, мок fetch)
test.sh               — проверка задеплоенного воркера (health + setWebhook)
.dev.vars.example     — пример секретов для локального запуска
```

## Переменные окружения (секреты)

| Имя | Обязательно | Где взять |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | да | @BotFather |
| `NVIDIA_API_KEY` | да | https://build.nvidia.com → API Keys (`nvapi-...`) |
| `TELEGRAM_SECRET` | нет | любая строка; если задана — проверяется заголовок вебхука |

---

## Инструкция: деплой в Cloudflare (Dashboard, без CLI)

### 1. Создай Worker

1. Зайди в https://dash.cloudflare.com → **Workers & Pages** → **Create** → **Create Worker**.
2. Имя: `nim-tg-bot` → **Deploy**.
3. Открой **Edit code** (или **Quick edit**) и **удали всё**, что там есть.
4. Вставь содержимое файла `src/index.js` из этого репозитория → **Deploy**.

> В Dashboard-редакторе код должен быть одним файлом-модулем с `export default { fetch(...) }` — наш `src/index.js` именно такой, импортов нет.

### 2. Добавь секреты

**Workers & Pages → nim-tg-bot → Settings → Variables and Secrets → Add**:

- `TELEGRAM_BOT_TOKEN` — токен бота (тип **Secret**)
- `NVIDIA_API_KEY` — ключ NIM (тип **Secret**)
- `TELEGRAM_SECRET` — по желанию (тип **Secret**)

Нажми **Deploy** после добавления.

### 3. Пропиши вебхук Telegram

Адрес воркера: `https://nim-tg-bot.<твой-субдомен>.workers.dev`

В Termux:

```bash
BOT_TOKEN="123456:ABC..."
WORKER_URL="https://nim-tg-bot.<твой-субдомен>.workers.dev"

curl -s "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  -d "url=$WORKER_URL/" \
  -d "allowed_updates=[\"message\",\"edited_message\"]"
```

Если задавал `TELEGRAM_SECRET`, добавь `-d "secret_token=$TELEGRAM_SECRET"`.

Проверка:

```bash
curl -s "https://api.telegram.org/bot$BOT_TOKEN/getWebhookInfo"
```

Должно быть `"url": "https://nim-tg-bot....workers.dev/"` и `pending_update_count: 0`.

### 4. Проверь

- Открой `https://nim-tg-bot.<субдомен>.workers.dev/` в браузере — увидишь JSON с `"model": "nvidia/nemotron-3.5-super-vl-120b-a12b"`.
- Напиши боту в Telegram `/start`, потом любой вопрос.

Или из Termux:

```bash
./test.sh "https://nim-tg-bot.<субдомен>.workers.dev" "123456:ABC..."
```

---

## Инструкция: деплой через Cloudflare Workspace / CLI

Если у тебя есть Cloudflare API-токен (Workers Scripts: Edit) и аккаунт:

```bash
cd nim-tg-bot
npm install
npx wrangler login          # или: export CLOUDFLARE_API_TOKEN=...
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put NVIDIA_API_KEY
npx wrangler deploy
```

`wrangler deploy` сам напечатает URL воркера — подставь его в `setWebhook` (шаг 3).

Локальный запуск:

```bash
cp .dev.vars.example .dev.vars   # впиши токены
npx wrangler dev
```

## Локальные тесты

```bash
node test/local-test.mjs
```

Проверяет: health, вызов NIM с нужной моделью, ответ в Telegram, команды, secret_token.

## Частые проблемы

- **`Wrong response from the webhook: 404`** — вебхук указывает на старый/неверный URL. Повтори `setWebhook` с актуальным адресом воркера.
- **`⚠️ Не задан NVIDIA_API_KEY`** — добавь секрет в Settings → Variables and Secrets и передеплой.
- **`⚠️ Ошибка NVIDIA NIM: HTTP 401`** — неверный ключ NIM.
- **`HTTP 404 ... model not found`** — модель недоступна на твоём аккаунте NIM; проверь список: `curl https://integrate.api.nvidia.com/v1/models`.
- **Бот молчит** — проверь `getWebhookInfo` (`last_error_message`) и логи: Workers → nim-tg-bot → **Logs** (Real-time logs).
