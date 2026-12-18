/**
 * Telegram bot on Cloudflare Workers -> NVIDIA NIM (OpenAI-compatible API).
 *
 * Модель захардкожена: выбор моделей в боте отсутствует.
 * Секреты (Environment Variables / Secrets в Cloudflare):
 *   TELEGRAM_BOT_TOKEN  - токен от @BotFather
 *   NVIDIA_API_KEY      - ключ с https://build.nvidia.com (nvapi-...)
 *   TELEGRAM_SECRET     - (опционально) secret_token для setWebhook
 */

import {
  markdownToTelegramHtml,
  splitTelegramHtml,
  telegramHtmlToPlain,
  buildCopyMarkup,
} from "./telegram-format.js";

const NVIDIA_MODEL = "nvidia/nemotron-3.5-super-vl-120b-a12b";
const NVIDIA_URL = "https://integrate.api.nvidia.com/v1/chat/completions";

/** Версия сборки: видно в GET / — помогает понять, что именно задеплоено. */
const BOT_VERSION = "1.4.0";

const HISTORY_KEY_PREFIX = "hist:"; // ключ в KV: hist:<chat_id>
const HISTORY_KV_TTL = 21600; // 6 часов — столько же, сколько TTL в памяти

const SYSTEM_PROMPT =
  "Ты — нейросеть, которая общается с пользователем в Telegram. " +
  "Отвечай кратко и по делу, на языке пользователя. " +
  "Оформляй ответы в Markdown: код, команды, конфиги и файлы — в блоках ``` с указанием языка " +
  "(```python, ```bash и т.п.), иначе по просьбе пользователя; ключевые слова — **жирным**, " +
  "пояснения — *курсивом*, имена функций и команд — `в строке`, цитаты — через >. " +
  "Markdown-таблицы не используй. Не оборачивай в код обычный текст. " +
  "Если спрашивают, кто ты или какая ты модель — просто скажи, что ты нейросеть, " +
  "без названий компаний, моделей и технических подробностей.";

const MAX_HISTORY = 20; // сколько сообщений (user+assistant) хранить в памяти
const MAX_CHATS = 500; // сколько чатов держим в кэше (вытесняем самые старые)
const HISTORY_TTL_MS = 6 * 60 * 60 * 1000; // контекст чата живёт 6 часов
const MAX_TG_LEN = 4000; // лимит Telegram 4096, оставляем запас
const TG_CHUNK_DELAY_MS = 400; // Telegram: ~1 сообщение в секунду на чат
const TG_RETRIES = 2; // повторы на 429/5xx при отправке в Telegram

// waitUntil после ответа Telegram живёт ~30 с, поэтому 60 с на NIM не влезали.
const NVIDIA_TIMEOUT_MS = 25000;
const NVIDIA_RETRIES = 1; // один повтор на 429/5xx

const RATE_LIMIT = 3; // запросов к модели на пользователя в минуту
const RATE_WINDOW_MS = 60 * 1000;
const RATE_KV_TTL = 120; // сек, чтобы ключ сам истёк после окна
const rateBuckets = new Map(); // быстрый счётчик внутри изолята

const MAX_SEEN_UPDATES = 500; // помним последние update_id для дедупликации

/** chat_id -> { messages, updatedAt } (живёт, пока жив изолят Worker'а) */
const history = new Map();

/** chat_id -> Promise: сообщения одного чата обрабатываются строго по очереди */
const chatQueues = new Map();

/** update_id, которые уже приняли (Telegram повторяет доставку при сбоях) */
const seenUpdates = new Set();
const seenUpdatesOrder = [];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET") {
      return json({
        ok: true,
        service: "nim-tg-bot",
        version: BOT_VERSION,
        webhook: url.pathname === "/" ? "POST /" : "POST " + url.pathname,
      });
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    // Проверка secret_token, если он задан (Telegram шлёт его в заголовке).
    if (env.TELEGRAM_SECRET) {
      const got = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (got !== env.TELEGRAM_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    // Telegram повторяет доставку, если не получил ответ; второй раз не отвечаем.
    if (update && typeof update.update_id === "number") {
      if (seenUpdates.has(update.update_id)) {
        return new Response("OK", { status: 200 });
      }
      rememberUpdate(update.update_id);
    }

    // Telegram ждёт быстрый 200, поэтому обработку отдаём в waitUntil.
    const task = handleUpdate(update, env).catch((e) => {
      console.error("handleUpdate error:", e && e.stack ? e.stack : e);
    });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    } else {
      await task;
    }

    return new Response("OK", { status: 200 });
  },
};

async function handleUpdate(update, env) {
  // Правки сообщений (edited_message) игнорируем: иначе бот ответит второй раз.
  const msg = update.message;
  if (!msg || !msg.chat) return;

  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();

  await withChatLock(chatId, () => handleMessage(env, chatId, msg, text));
}

async function handleMessage(env, chatId, msg, text) {
  if (!text) {
    if (msg.sticker || msg.photo || msg.voice) {
      await sendMessage(env, chatId, "Я понимаю только текст 🙂 Напиши вопрос словами.");
    }
    return;
  }

  // Команды
  if (text.startsWith("/")) {
    const cmd = text.split(/\s+/)[0].toLowerCase().split("@")[0];
    if (cmd === "/start" || cmd === "/help") {
      await sendMessage(
        env,
        chatId,
        "Привет! Я нейросеть 🤖\n" +
          "Просто напиши мне что-нибудь — отвечу.\n\n" +
          "/reset — начать разговор с чистого листа."
      );
      return;
    }
    if (cmd === "/reset") {
      history.delete(chatId);
      await deleteHistory(env, chatId);
      await sendMessage(env, chatId, "Начинаем с чистого листа ✅");
      return;
    }
    if (cmd === "/model") {
      await sendMessage(env, chatId, "Я просто нейросеть 🙂");
      return;
    }
    // неизвестная команда — отправим как обычный текст в модель
  }

  if (!env.NVIDIA_API_KEY) {
    await sendMessage(env, chatId, "⚠️ Я пока не настроена: не хватает ключа.");
    return;
  }

  const limit = await consumeRateLimit(env, chatId);
  if (!limit.allowed) {
    await sendMessage(
      env,
      chatId,
      "⏳ Лимит — " + RATE_LIMIT + " запроса в минуту. Попробуй ещё раз через " + limit.retryAfterSec + " с."
    );
    return;
  }

  const stopTyping = startTyping(env, chatId);
  try {
    const hist = await getHistory(env, chatId);
    const messages = [
      { role: "system", content: SYSTEM_PROMPT },
      ...hist,
      { role: "user", content: text },
    ];

    let answer;
    try {
      answer = await callNvidia(env, messages);
    } catch (e) {
      console.error("NVIDIA error:", e && e.stack ? e.stack : e);
      await sendMessage(env, chatId, "⚠️ Что-то пошло не так, попробуй ещё раз чуть позже.");
      return;
    }

    if (!answer) {
      await sendMessage(env, chatId, "Не получилось сформулировать ответ, попробуй перефразировать 🙂");
      return;
    }

    // Обновляем историю (храним исходный Markdown, а не HTML)
    hist.push({ role: "user", content: text });
    hist.push({ role: "assistant", content: answer });
    while (hist.length > MAX_HISTORY) hist.shift();
    await saveHistory(env, chatId, hist);

    // Markdown ответа -> HTML Telegram: блоки кода копируются тапом,
    // жирный/курсив/ссылки/цитаты отображаются нативно.
    const html = markdownToTelegramHtml(answer);
    const chunks = splitTelegramHtml(html, MAX_TG_LEN);
    const copyMarkup = buildCopyMarkup(answer);
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) await sleep(TG_CHUNK_DELAY_MS);
      const sent = await sendMessage(env, chatId, chunks[i], {
        html: true,
        reply_markup: i === 0 ? copyMarkup : undefined,
      });
      if (!sent) break; // дальше слать бессмысленно
    }
  } finally {
    stopTyping();
  }
}

/** Ставит задачи одного чата в очередь: без гонок в истории и дублей ответов. */
function withChatLock(chatId, task) {
  const prev = chatQueues.get(chatId) || Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.catch(() => {});
  chatQueues.set(chatId, tail);
  tail.then(() => {
    if (chatQueues.get(chatId) === tail) chatQueues.delete(chatId);
  });
  return run;
}

function rememberUpdate(id) {
  seenUpdates.add(id);
  seenUpdatesOrder.push(id);
  while (seenUpdatesOrder.length > MAX_SEEN_UPDATES) {
    seenUpdates.delete(seenUpdatesOrder.shift());
  }
}

/**
 * Лимит запросов к модели: RATE_LIMIT штук в минуту на chat_id.
 * Счётчик — окно по номеру минуты: rl:<chat_id>:<bucket>. Внутри изолята
 * быстро через Map, между изолятами — через KV (BOT_KV). Без KV работает
 * только память изолята.
 */
async function consumeRateLimit(env, chatId) {
  const now = Date.now();
  const bucket = Math.floor(now / RATE_WINDOW_MS);
  const key = "rl:" + chatId + ":" + bucket;
  const retryAfterSec = Math.max(1, Math.ceil(((bucket + 1) * RATE_WINDOW_MS - now) / 1000));

  let count = rateBuckets.get(key) || 0;
  if (env.BOT_KV) {
    try {
      const stored = await env.BOT_KV.get(key);
      const kvCount = Number(stored) || 0;
      if (kvCount > count) count = kvCount;
    } catch (e) {
      console.error("KV rate limit get failed:", e && e.message ? e.message : e);
    }
  }

  if (count >= RATE_LIMIT) return { allowed: false, retryAfterSec: retryAfterSec };

  const next = count + 1;
  rateBuckets.set(key, next);
  // Чистим счётчики прошлых минут, чтобы Map не рос бесконечно.
  if (rateBuckets.size > MAX_CHATS * 4) {
    for (const k of rateBuckets.keys()) {
      if (!k.endsWith(":" + bucket)) rateBuckets.delete(k);
    }
  }
  if (env.BOT_KV) {
    try {
      await env.BOT_KV.put(key, String(next), { expirationTtl: RATE_KV_TTL });
    } catch (e) {
      console.error("KV rate limit put failed:", e && e.message ? e.message : e);
    }
  }
  return { allowed: true, retryAfterSec: retryAfterSec };
}

/**
 * История: сначала память изолята (быстро), потом KV (переживает деплой и
 * холодный старт). Без биндинга BOT_KV работает как раньше — только память.
 */
async function getHistory(env, chatId) {
  const cached = history.get(chatId);
  if (cached) {
    if (Date.now() - cached.updatedAt > HISTORY_TTL_MS) {
      history.delete(chatId);
    } else {
      // LRU: переставляем чат в конец Map, чтобы старые вытеснялись первыми.
      history.delete(chatId);
      history.set(chatId, cached);
      return cached.messages;
    }
  }

  if (!env.BOT_KV) return [];
  try {
    const stored = await env.BOT_KV.get(HISTORY_KEY_PREFIX + chatId, "json");
    if (!stored || !Array.isArray(stored.messages)) return [];
    const updatedAt = Number(stored.updatedAt) || 0;
    if (Date.now() - updatedAt > HISTORY_TTL_MS) {
      await deleteHistory(env, chatId);
      return [];
    }
    saveMemory(chatId, stored.messages, updatedAt);
    return stored.messages;
  } catch (e) {
    console.error("KV get failed:", e && e.message ? e.message : e);
    return [];
  }
}

async function saveHistory(env, chatId, messages) {
  const updatedAt = Date.now();
  saveMemory(chatId, messages, updatedAt);
  if (!env.BOT_KV) return;
  try {
    await env.BOT_KV.put(HISTORY_KEY_PREFIX + chatId, JSON.stringify({ messages, updatedAt }), {
      expirationTtl: HISTORY_KV_TTL,
    });
  } catch (e) {
    console.error("KV put failed:", e && e.message ? e.message : e);
  }
}

async function deleteHistory(env, chatId) {
  if (!env.BOT_KV) return;
  try {
    await env.BOT_KV.delete(HISTORY_KEY_PREFIX + chatId);
  } catch (e) {
    console.error("KV delete failed:", e && e.message ? e.message : e);
  }
}

function saveMemory(chatId, messages, updatedAt) {
  history.delete(chatId);
  history.set(chatId, { messages, updatedAt });
  while (history.size > MAX_CHATS) {
    const oldest = history.keys().next().value;
    history.delete(oldest);
  }
}

async function callNvidia(env, messages) {
  let lastError;
  for (let attempt = 0; attempt <= NVIDIA_RETRIES; attempt++) {
    try {
      return await callNvidiaOnce(env, messages);
    } catch (e) {
      lastError = e;
      if (!e || !e.retryable || attempt === NVIDIA_RETRIES) break;
      await sleep(Math.min(e.retryAfterMs || 800, 3000));
    }
  }
  throw lastError;
}

async function callNvidiaOnce(env, messages) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NVIDIA_TIMEOUT_MS);
  try {
    const res = await fetch(NVIDIA_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + env.NVIDIA_API_KEY,
      },
      body: JSON.stringify({
        model: NVIDIA_MODEL,
        messages,
        temperature: 0.6,
        top_p: 0.95,
        max_tokens: 1024,
        stream: false,
        // thinking выключаем: иначе reasoning съедает max_tokens и content пустеет
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal: controller.signal,
    });

    const raw = await res.text();
    if (!res.ok) {
      const err = new Error("HTTP " + res.status + ": " + raw.slice(0, 300));
      err.retryable = res.status === 429 || res.status >= 500;
      err.retryAfterMs = parseRetryAfterMs(res.headers.get("Retry-After"));
      throw err;
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error("Некорректный JSON от NIM: " + raw.slice(0, 200));
    }
    const choice = data.choices && data.choices[0];
    const content = choice && choice.message && choice.message.content;
    return typeof content === "string" ? content.trim() : "";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * «печатает…» держится в Telegram ~5 с, поэтому обновляем его каждые 4 с,
 * пока модель думает (ответ может идти до 25 с). Возвращает функцию остановки.
 */
function startTyping(env, chatId) {
  sendChatAction(env, chatId, "typing");
  const timer = setInterval(() => sendChatAction(env, chatId, "typing"), 4000);
  return () => clearInterval(timer);
}

async function sendChatAction(env, chatId, action) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  try {
    await fetch("https://api.telegram.org/bot" + token + "/sendChatAction", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action }),
    });
  } catch (e) {
    console.error("sendChatAction failed:", e && e.message ? e.message : e);
  }
}

/**
 * options.html   — text уже в HTML Telegram (не конвертировать повторно)
 * options.plain  — отправить как обычный текст без parse_mode
 * options.reply_markup — клавиатура/кнопка под сообщением
 */
async function sendMessage(env, chatId, text, options = {}, attempt = 0) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error("TELEGRAM_BOT_TOKEN не задан");
    return false;
  }
  const opts = options || {};
  const outgoing = opts.plain ? String(text) : opts.html ? String(text) : markdownToTelegramHtml(text);
  const payload = {
    chat_id: chatId,
    text: outgoing,
    disable_web_page_preview: true,
  };
  if (!opts.plain) payload.parse_mode = "HTML";
  if (opts.reply_markup) payload.reply_markup = opts.reply_markup;

  const res = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (res.ok) return true;

  const raw = await res.text();

  // Telegram не принял HTML-разметку -> шлём тот же текст без parse_mode.
  if (!opts.plain && res.status === 400 && /parse|entity|html/i.test(raw)) {
    console.error("sendMessage HTML rejected, fallback to plain:", raw.slice(0, 200));
    return sendMessage(env, chatId, telegramHtmlToPlain(outgoing), { ...opts, plain: true }, attempt);
  }

  const canRetry = attempt < TG_RETRIES && (res.status === 429 || res.status >= 500);
  if (canRetry) {
    const retryAfterMs = parseTelegramRetryAfter(raw);
    await sleep(Math.min(retryAfterMs || 1000, 5000));
    return sendMessage(env, chatId, text, options, attempt + 1);
  }
  console.error("sendMessage failed:", res.status, raw.slice(0, 300));
  return false;
}

function parseRetryAfterMs(value) {
  if (!value) return 0;
  const sec = Number(value);
  if (Number.isFinite(sec)) return Math.max(0, sec * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

function parseTelegramRetryAfter(raw) {
  try {
    const data = JSON.parse(raw);
    const sec = data && data.parameters && data.parameters.retry_after;
    return typeof sec === "number" ? sec * 1000 : 0;
  } catch {
    return 0;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
