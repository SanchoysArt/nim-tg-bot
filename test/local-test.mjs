// Локальный тест логики воркера без сети: мокаем global.fetch.
// Запуск: node test/local-test.mjs
import worker from "../src/index.js";
import { markdownToTelegramHtml, splitTelegramHtml, telegramHtmlToPlain } from "../src/telegram-format.js";

const calls = [];
const origFetch = globalThis.fetch;

let tg429Once = false;
let nim500Once = false;
let tgHtmlRejectOnce = false;

const LONG_ANSWER = "a".repeat(3999) + "😀" + "b".repeat(2000);
const MARKDOWN_ANSWER =
  "Вот пример:\n\n**важно** и *курсив*, `inline`.\n\n```js\nconsole.log('hi');\n```\n\n> цитата";

// Фейковый KV: та же семантика get(key, "json") / put(key, value, {expirationTtl}).
const kvStore = new Map();
const kvPuts = [];
const kv = {
  async get(key, type) {
    const value = kvStore.get(key);
    if (value === undefined) return null;
    return type === "json" ? JSON.parse(value) : value;
  },
  async put(key, value, options) {
    kvPuts.push({ key, options });
    kvStore.set(key, String(value));
  },
  async delete(key) {
    kvStore.delete(key);
  },
};

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ url: u, body });

  if (u.includes("integrate.api.nvidia.com")) {
    if (nim500Once) {
      nim500Once = false;
      return new Response("upstream boom", { status: 500 });
    }
    const last = body.messages[body.messages.length - 1];
    const content =
      last.content === "LONG"
        ? LONG_ANSWER
        : last.content === "MD"
          ? MARKDOWN_ANSWER
          : "Привет из NIM! " + body.model;
    return new Response(
      JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  if (u.includes("api.telegram.org")) {
    if (u.endsWith("/sendMessage") && tgHtmlRejectOnce && body && body.parse_mode === "HTML") {
      tgHtmlRejectOnce = false;
      return new Response(
        JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }),
        { status: 400 }
      );
    }
    if (tg429Once && u.endsWith("/sendMessage")) {
      tg429Once = false;
      return new Response(
        JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 0 } }),
        { status: 429 }
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  return new Response("not mocked", { status: 500 });
};

const env = { TELEGRAM_BOT_TOKEN: "TEST_TOKEN", NVIDIA_API_KEY: "nvapi-test" };
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
async function flush() {
  await Promise.all(pending.splice(0));
}

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exitCode = 1;
  } else {
    console.log("ok  -", msg);
  }
}

function post(update, extraEnv = {}, headers = {}) {
  return worker.fetch(
    new Request("https://example.workers.dev/", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(update),
    }),
    { ...env, ...extraEnv },
    ctx
  );
}

const nimCalls = () => calls.filter((c) => c.url.includes("nvidia"));
const tgCalls = () => calls.filter((c) => c.url.includes("telegram") && c.url.endsWith("/sendMessage"));
const tgActions = () => calls.filter((c) => c.url.includes("telegram") && c.url.endsWith("/sendChatAction"));

// 1. GET health
{
  const res = await worker.fetch(new Request("https://example.workers.dev/"), env, ctx);
  const raw = await res.text();
  assert(res.status === 200, "GET health -> 200");
  assert(raw.includes("nim-tg-bot"), "health отвечает сервисом");
  assert(/"version": "1\.5\.0"/.test(raw), "health отдаёт версию сборки");
  assert(!/nvidia|nemotron|"model"/i.test(raw), "health не палит модель");
}

// 2. Обычное сообщение -> NIM -> Telegram
{
  calls.length = 0;
  const res = await post({ message: { chat: { id: 42 }, text: "Привет" } });
  assert(res.status === 200, "POST update -> 200");
  await flush();
  const nim = nimCalls()[0];
  const tg = tgCalls()[0];
  assert(!!nim, "вызван NVIDIA NIM");
  assert(nim && nim.body.model === "nvidia/nemotron-3.5-super-vl-120b-a12b", "модель захардкожена");
  assert(nim && nim.body.messages[0].role === "system", "системный промпт ушёл первым сообщением");
  assert(
    nim && /нейросеть/.test(nim.body.messages[0].content) && nim.body.messages[0].content.length > 200,
    "системный промпт содержит инструкции"
  );
  const lastMsg = nim && nim.body.messages[nim.body.messages.length - 1];
  assert(lastMsg && lastMsg.role === "user" && lastMsg.content === "Привет", "текст пользователя ушёл в модель");
  assert(nim && nim.body.max_tokens === 2048, "max_tokens увеличен до 2048");
  assert(
    nim && nim.body.chat_template_kwargs && nim.body.chat_template_kwargs.enable_thinking === false,
    "thinking выключен (content не пустеет)"
  );
  assert(!!tg && tg.body.chat_id === 42, "ответ ушёл в Telegram");
  assert(tg && tg.body.text.includes("Привет из NIM!"), "текст ответа из NIM");
}

// 3. /start не вызывает NIM и не палит модель
{
  calls.length = 0;
  await post({ message: { chat: { id: 42 }, text: "/start" } });
  await flush();
  assert(!calls.some((c) => c.url.includes("nvidia")), "/start не дёргает NIM");
  const tgStart = tgCalls()[0];
  const startText = (tgStart && tgStart.body.text) || "";
  assert(!!tgStart, "/start отвечает в Telegram");
  assert(!/nvidia|nemotron|модел/i.test(startText), "/start не упоминает NVIDIA/модель");
  assert(/нейросет/i.test(startText), "/start представляется нейросетью");
}

// 3b. /model не палит модель
{
  calls.length = 0;
  await post({ message: { chat: { id: 42 }, text: "/model" } });
  await flush();
  const modelText = (tgCalls()[0] && tgCalls()[0].body.text) || "";
  assert(!/nvidia|nemotron/i.test(modelText), "/model не палит NVIDIA/модель");
}

// 4. secret_token
{
  calls.length = 0;
  const res = await post(
    { message: { chat: { id: 501 }, text: "hi" } },
    { TELEGRAM_SECRET: "s3cret" },
    { "X-Telegram-Bot-Api-Secret-Token": "wrong" }
  );
  assert(res.status === 403, "неверный secret -> 403");
  await flush();
  assert(calls.length === 0, "при неверном secret ничего не отправляется");

  const okRes = await post(
    { message: { chat: { id: 501 }, text: "/start" } },
    { TELEGRAM_SECRET: "s3cret" },
    { "X-Telegram-Bot-Api-Secret-Token": "s3cret" }
  );
  assert(okRes.status === 200, "верный secret -> 200");
  await flush();
  assert(tgCalls().length === 1, "верный secret пропускает апдейт");
}

// 5. Повторная доставка update_id не даёт второй ответ
{
  calls.length = 0;
  const update = { update_id: 9001, message: { chat: { id: 601 }, text: "дубль" } };
  await post(update);
  await post(update);
  await flush();
  assert(nimCalls().length === 1, "повтор update_id не дёргает NIM второй раз");
  assert(tgCalls().length === 1, "повтор update_id не отвечает дважды");
}

// 6. edited_message игнорируется (иначе бот отвечает на правку второй раз)
{
  calls.length = 0;
  await post({ update_id: 9002, edited_message: { chat: { id: 602 }, text: "правка" } });
  await flush();
  assert(calls.length === 0, "edited_message игнорируется");
}

// 7. Два сообщения подряд в один чат обрабатываются по очереди (без гонок)
{
  calls.length = 0;
  await post({ update_id: 9003, message: { chat: { id: 700 }, text: "первый" } });
  await post({ update_id: 9004, message: { chat: { id: 700 }, text: "второй" } });
  await flush();
  const nim = nimCalls();
  const tg = tgCalls();
  assert(nim.length === 2, "оба сообщения дошли до NIM");
  assert(nim[0].body.messages.at(-1).content === "первый", "первым обработан «первый»");
  assert(nim[1].body.messages.at(-1).content === "второй", "вторым обработан «второй»");
  assert(
    nim[1].body.messages.some((m) => m.role === "assistant"),
    "второй запрос видит ответ на первый"
  );
  assert(nim[1].body.messages.length === nim[0].body.messages.length + 2, "история выросла на пару сообщений");
  assert(tg.length === 2 && tg[1].body.text.includes("Привет из NIM!"), "оба ответа доставлены");
}

// 8. NIM 500 -> один повтор
{
  calls.length = 0;
  nim500Once = true;
  await post({ update_id: 9005, message: { chat: { id: 800 }, text: "переживи 500" } });
  await flush();
  assert(nimCalls().length === 2, "NIM 500 -> повтор запроса");
  const tg = tgCalls();
  assert(tg.length === 1 && tg[0].body.text.includes("Привет из NIM!"), "после повтора ответ доставлен");
}

// 9. Telegram 429 -> повторная отправка
{
  calls.length = 0;
  tg429Once = true;
  await post({ update_id: 9006, message: { chat: { id: 801 }, text: "переживи 429" } });
  await flush();
  const tg = tgCalls();
  assert(tg.length === 2, "Telegram 429 -> повтор отправки");
  assert(tg[1].body.text.includes("Привет из NIM!"), "после повтора текст тот же");
}

// 10. Длинный ответ режется без потери текста и без разрыва эмодзи
{
  calls.length = 0;
  await post({ update_id: 9007, message: { chat: { id: 802 }, text: "LONG" } });
  await flush();
  const tg = tgCalls();
  assert(tg.length === 2, "длинный ответ порезан на 2 части");
  assert(tg[0].body.text.length === 3999, "первая часть ровно по лимиту");
  assert(tg[1].body.text.startsWith("😀"), "эмодзи не разрезан пополам");
  assert(tg[0].body.text.isWellFormed() && tg[1].body.text.isWellFormed(), "части корректны по UTF-16");
  assert(tg[0].body.text + tg[1].body.text === LONG_ANSWER, "текст не потерялся при нарезке");
}

// 11. Без ключа NIM бот честно сообщает о настройке
{
  calls.length = 0;
  await post({ update_id: 9008, message: { chat: { id: 803 }, text: "без ключа" } }, { NVIDIA_API_KEY: "" });
  await flush();
  const tg = tgCalls();
  assert(!calls.some((c) => c.url.includes("nvidia")), "без ключа NIM не вызывается");
  assert(tg.length === 1 && /настроена/.test(tg[0].body.text), "без ключа бот сообщает о настройке");
}

// 12. История пишется в KV с TTL 6 часов
{
  const envKv = { ...env, BOT_KV: kv };
  kvStore.clear();
  kvPuts.length = 0;
  calls.length = 0;
  await worker.fetch(
    new Request("https://example.workers.dev/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ update_id: 9010, message: { chat: { id: 900 }, text: "первый в KV" } }),
    }),
    envKv,
    ctx
  );
  await flush();
  assert(kvStore.has("hist:900"), "история записана в KV");
  assert(
    kvPuts.some((p) => p.options && p.options.expirationTtl === 21600),
    "у ключа KV есть TTL 6 часов"
  );
}

// 13. Новый изолят (пустая память) поднимает историю из KV
{
  const envKv = { ...env, BOT_KV: kv };
  const fresh = (await import("../src/index.js?fresh=1")).default;
  calls.length = 0;
  await fresh.fetch(
    new Request("https://example.workers.dev/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ update_id: 9011, message: { chat: { id: 900 }, text: "второй в KV" } }),
    }),
    envKv,
    ctx
  );
  await flush();
  const nim = nimCalls()[0];
  assert(!!nim, "новый изолят вызвал NIM");
  assert(nim.body.messages.some((m) => m.content === "первый в KV"), "история поднялась из KV");
  assert(nim.body.messages.some((m) => m.role === "assistant"), "в истории есть ответ ассистента");
}

// 14. /reset чистит и память, и KV
{
  const envKv = { ...env, BOT_KV: kv };
  calls.length = 0;
  await worker.fetch(
    new Request("https://example.workers.dev/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ update_id: 9012, message: { chat: { id: 900 }, text: "/reset" } }),
    }),
    envKv,
    ctx
  );
  await flush();
  assert(!kvStore.has("hist:900"), "/reset удаляет историю из KV");
  const tg = tgCalls()[0];
  assert(!!tg && /чистого листа/.test(tg.body.text), "/reset отвечает пользователю");
}

// 15. Ответ в Markdown приходит в Telegram как HTML (код, курсив, жирный, цитата)
{
  calls.length = 0;
  await post({ update_id: 9013, message: { chat: { id: 910 }, text: "MD" } });
  await flush();
  const tg = tgCalls();
  const msg = tg[0];
  assert(tg.length === 1 && msg.body.parse_mode === "HTML", "ответ отправлен с parse_mode=HTML");
  assert(msg.body.text.includes("<b>важно</b>"), "**жирный** -> <b>");
  assert(msg.body.text.includes("<i>курсив</i>"), "*курсив* -> <i>");
  assert(msg.body.text.includes("<code>inline</code>"), "`инлайн-код` -> <code>");
  assert(
    msg.body.text.includes('<pre><code class="language-js">') &&
      msg.body.text.includes("console.log('hi');"),
    "```код``` -> <pre><code class=language-js>"
  );
  assert(msg.body.text.includes("<blockquote>цитата</blockquote>"), "> цитата -> <blockquote>");
  const kb = msg.body.reply_markup && msg.body.reply_markup.inline_keyboard;
  assert(
    kb && kb[0][0].copy_text && kb[0][0].copy_text.text === "console.log('hi');",
    "кнопка copy_text копирует код"
  );
}

// 16. Пока модель думает, бот шлёт status «печатает…»
{
  calls.length = 0;
  await post({ update_id: 9014, message: { chat: { id: 911 }, text: "Привет" } });
  await flush();
  const actions = tgActions();
  assert(
    actions.length >= 1 && actions[0].body.action === "typing" && actions[0].body.chat_id === 911,
    "sendChatAction typing отправлен"
  );
  const firstAction = calls.findIndex((c) => c.url.endsWith("/sendChatAction"));
  const firstMsg = calls.findIndex((c) => c.url.endsWith("/sendMessage"));
  assert(firstAction !== -1 && firstMsg !== -1 && firstAction < firstMsg, "typing ушёл до ответа");
}

// 17. Если Telegram не принял HTML — ответ уходит обычным текстом
{
  calls.length = 0;
  tgHtmlRejectOnce = true;
  await post({ update_id: 9015, message: { chat: { id: 912 }, text: "MD" } });
  await flush();
  const tg = tgCalls();
  assert(tg.length === 2, "HTML отклонён -> одна повторная отправка");
  assert(tg[1].body.parse_mode === undefined, "повтор без parse_mode");
  assert(!tg[1].body.text.includes("<b>"), "повтор уходит обычным текстом");
  assert(/важно/.test(tg[1].body.text), "текст ответа сохранён");
}

// 18. Нарезка HTML не ломает теги и лимит
{
  const html = markdownToTelegramHtml("```js\n" + "x".repeat(9000) + "\n```");
  const parts = splitTelegramHtml(html, 4000);
  assert(parts.length >= 3, "длинный блок кода порезан на части");
  assert(parts.every((p) => p.length <= 4000), "каждая часть в пределах лимита");
  assert(parts.every((p) => p.startsWith("<pre><code") && p.endsWith("</code></pre>")), "каждая часть — цельный блок кода");
  assert(parts.join("").replace(/<[^>]+>/g, "").length >= 9000, "код не потерялся");
  assert(telegramHtmlToPlain("<b>&amp;тест</b>") === "&тест", "HTML -> plain для fallback");
}

// 19. Нет лимита на число сообщений в минуту
{
  calls.length = 0;
  const putsBefore = kvPuts.length;
  for (let i = 1; i <= 6; i++) {
    await post({ update_id: 9100 + i, message: { chat: { id: 930 }, text: "запрос " + i } });
    await flush();
  }
  const nim = nimCalls();
  const tg = tgCalls();
  assert(nim.length === 6, "все 6 сообщений подряд ушли в модель");
  assert(tg.length === 6, "на все 6 сообщений пришёл ответ");
  assert(tg.every((c) => !/Лимит/i.test(c.body.text)), "бот не отвечает про лимит");
  assert(
    kvPuts.slice(putsBefore).every((p) => !String(p.key).startsWith("rl:")),
    "счётчик лимита в KV больше не пишется"
  );
}

globalThis.fetch = origFetch;
console.log(process.exitCode ? "\nЕСТЬ ОШИБКИ" : "\nВсе тесты прошли ✅");
