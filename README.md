# nim-tg-bot

Telegram-бот на **Cloudflare Workers**, который отвечает через **NVIDIA NIM** (OpenAI-совместимый API).

Модель захардкожена, выбора моделей в боте нет:

```
nvidia/nemotron-3.5-super-vl-120b-a12b
```

## Что умеет

- Отвечает на любые текстовые сообщения через NIM.
- В общении с пользователем бот представляется просто **нейросетью** — без упоминаний NVIDIA, названий моделей и технических подробностей. Модель не палит и `GET /`.
- Помнит контекст диалога: последние 20 сообщений, до 500 чатов, TTL 6 часов. История лежит в KV (`BOT_KV`), поэтому переживает деплой и холодный старт; без биндинга KV работает только память изолята.
- Сообщения одного чата обрабатываются строго по очереди — история не перемешивается, дублей ответов нет.
- Повторная доставка `update_id` от Telegram не приводит ко второму ответу.
- Правки сообщений (`edited_message`) игнорируются, чтобы бот не отвечал на них заново.
- Повторы при `429`/`5xx`: для Telegram учитывается `retry_after`, для NIM — `Retry-After`.
- **Ограничений по сообщениям в минуту нет**: можно писать сколько угодно, бот отвечает на каждое в порядке очереди (раньше был лимит 3 запроса в минуту — убран).
- Сильный системный промпт (`SYSTEM_PROMPT` в `src/index.js`): модель думает над задачей, проверяет вычисления и код, не выдумывает факты, задаёт уточняющий вопрос при неоднозначности, отвечает на языке пользователя и оформляет код блоками. Промпт уходит первым сообщением в NIM и в историю чата не попадает.
- `max_tokens: 2048` — запас на длинные ответы и блоки кода.
- Команды: `/start`, `/help`, `/reset` (очистить контекст), `/model` (ответит «Я просто нейросеть 🙂»).
- Оформляет ответы модели: **жирный**, *курсив*, `инлайн-код`, зачёркнутый текст, ссылки, цитаты и блоки кода. Markdown модели конвертируется в HTML-разметку Telegram (`src/telegram-format.js`).
- Блоки кода приходят как `<pre><code>` — копируются одним тапом в клиенте Telegram; под ответом с коротким кодом (до 256 символов) появляется кнопка **📋 Скопировать код** (`copy_text`).
- Пока модель думает, у бота статус **«печатает…»**: `sendChatAction` повторяется каждые 4 с (статус в Telegram живёт ~5 с).
- Длинные ответы режет на части под лимит Telegram 4096 (не разрывая эмодзи и HTML-теги), с паузой между частями.
- `reasoning` (thinking) у модели выключен: иначе он съедает `max_tokens` и `content` остаётся пустым.
- Проверка `secret_token` вебхука (`TELEGRAM_SECRET`).

## Структура

```
src/index.js          — код воркера (fetch handler + вызов NIM + Telegram)
src/telegram-format.js — Markdown → HTML Telegram, безопасная нарезка, кнопка copy_text
scripts/deploy.mjs    — деплой через Cloudflare REST API (без wrangler и node_modules)
wrangler.toml         — конфиг Worker'а (name, compatibility_date, observability)
test/local-test.mjs   — локальные тесты логики (без сети, мок fetch)
test.sh               — проверка задеплоенного воркера (health + setWebhook)
.dev.vars.example     — пример секретов для локального запуска и деплоя
```

## Переменные окружения (секреты)

| Имя | Обязательно | Где взять |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | да | @BotFather |
| `NVIDIA_API_KEY` | да | https://build.nvidia.com → API Keys (`nvapi-...`) |
| `TELEGRAM_SECRET` | **рекомендуется** | любая случайная строка; проверяется заголовок вебхука |

Только для `scripts/deploy.mjs` (в `.dev.vars`, в воркер не уходят):

| Имя | Зачем |
|---|---|
| `CLOUDFLARE_API_TOKEN` | токен с правом **Workers Scripts: Edit** |
| `CLOUDFLARE_ACCOUNT_ID` | id аккаунта |
| `WORKER_URL` | адрес воркера для `setWebhook` |

`.dev.vars` в `.gitignore` — не коммить его.

### KV для истории

История диалогов хранится в KV-неймспейсе `BOT_KV` (секция `[[kv_namespaces]]` в `wrangler.toml`):

```
hist:<chat_id> -> { messages, updatedAt }, TTL 6 часов
```

Создать неймспейс и получить id:

```bash
npx wrangler kv namespace create BOT_KV
# или через API:
curl -X POST -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H "Content-Type: application/json" \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/storage/kv/namespaces" \
  -d '{"title":"nim-tg-bot-history"}'
```

`id` впиши в `wrangler.toml` → `scripts/deploy.mjs` сам привяжет биндинг при деплое.
Без биндинга бот работает, но помнит контекст только внутри изолята (теряется при деплое).

---

## Быстрый деплой через API (без wrangler)

Подходит для Termux/Android: нужен только Node 18+ и токен Cloudflare.

```bash
cd nim-tg-bot
cp .dev.vars.example .dev.vars   # впиши TELEGRAM_BOT_TOKEN, NVIDIA_API_KEY,
                                 # TELEGRAM_SECRET, CLOUDFLARE_API_TOKEN,
                                 # CLOUDFLARE_ACCOUNT_ID, WORKER_URL
chmod 600 .dev.vars
node scripts/deploy.mjs
```

Скрипт делает три шага:

1. загружает `src/index.js` как модуль воркера (multipart PUT) и привязывает KV-биндинг `BOT_KV` из `wrangler.toml`;
2. обновляет секреты `TELEGRAM_BOT_TOKEN`, `NVIDIA_API_KEY`, `TELEGRAM_SECRET`;
3. вызывает `setWebhook` с `secret_token` и `allowed_updates=["message"]`, затем печатает `getWebhookInfo`.

Флаги:

```bash
node scripts/deploy.mjs --code-only          # только код, без секретов и вебхука
node scripts/deploy.mjs --no-webhook         # код + секреты
node scripts/deploy.mjs --url https://...    # перепрописать вебхук на другой адрес
```

`name` и `compatibility_date` скрипт берёт из `wrangler.toml`, так что конфиг не дублируется.

---

## Деплой через Dashboard (без CLI)

1. https://dash.cloudflare.com → **Workers & Pages** → **Create** → **Create Worker**.
2. Имя: `nim-tg-bot` → **Deploy** → **Edit code** → удалить всё → вставить `src/index.js` → **Deploy**.
   В Dashboard-редакторе код должен быть одним модулем с `export default { fetch(...) }` — наш файл именно такой, импортов нет.
3. **Settings → Variables and Secrets → Add**: `TELEGRAM_BOT_TOKEN`, `NVIDIA_API_KEY`, `TELEGRAM_SECRET` (тип **Secret**) → **Deploy**.
4. Вебхук:

```bash
BOT_TOKEN="123456:ABC..."
WORKER_URL="https://nim-tg-bot.<твой-субдомен>.workers.dev"
SECRET="та же строка, что в TELEGRAM_SECRET"

curl -s "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  -d "url=$WORKER_URL/" \
  -d "allowed_updates=[\"message\"]" \
  -d "secret_token=$SECRET"
```

Проверка: `curl -s "https://api.telegram.org/bot$BOT_TOKEN/getWebhookInfo"` — `url` на воркер, `pending_update_count: 0`, `last_error_message` нет.

---

## Деплой через wrangler

```bash
npm install
npx wrangler login          # или: export CLOUDFLARE_API_TOKEN=...
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put NVIDIA_API_KEY
npx wrangler secret put TELEGRAM_SECRET
npx wrangler deploy
```

Локальный запуск:

```bash
cp .dev.vars.example .dev.vars   # впиши токены
npx wrangler dev
```

---

## Проверка

Открой `WORKER_URL` в браузере — увидишь health-JSON (модель там намеренно не показывается):

```json
{ "ok": true, "service": "nim-tg-bot", "version": "1.5.0", "webhook": "POST /" }
```

Напиши боту `/start`, потом любой вопрос. Или из Termux:

```bash
./test.sh "$WORKER_URL" "$BOT_TOKEN" "$SECRET"
```

`POST` без заголовка `X-Telegram-Bot-Api-Secret-Token` при заданном `TELEGRAM_SECRET` должен отдавать `403`.

## Локальные тесты

```bash
node test/local-test.mjs
```

Покрыто: health без модели и с версией сборки, вызов NIM с нужной моделью, системным промптом первым сообщением и `enable_thinking: false`, `max_tokens: 2048`, ответ в Telegram, команды, `secret_token`, дедупликация `update_id`, игнор `edited_message`, очередь сообщений одного чата, ретраи NIM `500` и Telegram `429`, нарезка длинного ответа без разрыва эмодзи, работа без ключа, запись истории в KV и восстановление её новым изолятом, очистка KV по `/reset`, отсутствие лимита на число сообщений в минуту.

## Частые проблемы

- **`Wrong response from the webhook: 404`** — вебхук указывает на старый/неверный URL. Повтори `setWebhook` (или `node scripts/deploy.mjs --url ...`).
- **`403 Forbidden` в логах Telegram** — в вебхуке не задан `secret_token` или он не совпадает с `TELEGRAM_SECRET` в воркере.
- **`⚠️ Не задан NVIDIA_API_KEY`** — добавь секрет и передеплой.
- **`⚠️ Что-то пошло не так`** — смотри логи: Workers → nim-tg-bot → **Logs**. Частые причины: `HTTP 401` (неверный ключ), `HTTP 404 model not found` (модель недоступна на аккаунте), `HTTP 429` (лимит).
- **Бот молчит** — проверь `getWebhookInfo` (`last_error_message`) и Real-time logs воркера.
- **Контекст сбрасывается после деплоя** — не привязан `BOT_KV`: проверь `[[kv_namespaces]]` в `wrangler.toml` и биндинг в настройках воркера.
- **Ответ «Не получилось сформулировать ответ»** — модель вернула пустой `content`; thinking у нас выключен, так что чаще это лимит `max_tokens` или отказ модели. Повтори вопрос.
- **Долгие ответы обрываются** — `ctx.waitUntil` живёт около 30 с после ответа Telegram, поэтому таймаут NIM стоит 25 с; при более медленном NIM ответ может не дойти.
