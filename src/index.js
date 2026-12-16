/**
 * Telegram bot on Cloudflare Workers -> NVIDIA NIM (OpenAI-compatible API).
 *
 * Модель захардкожена: выбор моделей в боте отсутствует.
 * Секреты (Environment Variables / Secrets в Cloudflare):
 *   TELEGRAM_BOT_TOKEN  - токен от @BotFather
 *   NVIDIA_API_KEY      - ключ с https://build.nvidia.com (nvapi-...)
 *   TELEGRAM_SECRET     - (опционально) secret_token для setWebhook
 */

const NVIDIA_MODEL = "nvidia/nemotron-3.5-super-vl-120b-a12b";
const NVIDIA_URL = "https://integrate.api.nvidia.com/v1/chat/completions";

const SYSTEM_PROMPT =
  "Ты — нейросеть, которая общается с пользователем в Telegram. " +
  "Отвечай кратко и по делу, на языке пользователя. " +
  "Не используй markdown-таблицы и длинные блоки кода без необходимости. " +
  "Если спрашивают, кто ты или какая ты модель — просто скажи, что ты нейросеть, " +
  "без названий компаний, моделей и технических подробностей.";

const MAX_HISTORY = 20; // сколько сообщений (user+assistant) хранить в памяти
const MAX_TG_LEN = 4000; // лимит Telegram 4096, оставляем запас
const NVIDIA_TIMEOUT_MS = 60000;

/** Простая in-memory история по chat_id (живёт, пока жив изолят Worker'а). */
const history = new Map();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET") {
      return json({
        ok: true,
        service: "nim-tg-bot",
        model: NVIDIA_MODEL,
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
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat) return;

  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();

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

  const hist = history.get(chatId) || [];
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

  if (!answer) answer = "…";

  // Обновляем историю
  hist.push({ role: "user", content: text });
  hist.push({ role: "assistant", content: answer });
  while (hist.length > MAX_HISTORY) hist.shift();
  history.set(chatId, hist);

  for (const chunk of splitMessage(answer, MAX_TG_LEN)) {
    await sendMessage(env, chatId, chunk);
  }
}

async function callNvidia(env, messages) {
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
      }),
      signal: controller.signal,
    });

    const raw = await res.text();
    if (!res.ok) {
      throw new Error("HTTP " + res.status + ": " + raw.slice(0, 300));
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

async function sendMessage(env, chatId, text) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error("TELEGRAM_BOT_TOKEN не задан");
    return;
  }
  const res = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) {
    console.error("sendMessage failed:", res.status, (await res.text()).slice(0, 300));
  }
}

function splitMessage(text, limit) {
  if (text.length <= limit) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit * 0.5) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) parts.push(rest);
  return parts;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
