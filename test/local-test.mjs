// Локальный тест логики воркера без сети: мокаем global.fetch.
// Запуск: node test/local-test.mjs
import worker from "../src/index.js";

const calls = [];
const origFetch = globalThis.fetch;

globalThis.fetch = async (url, init = {}) => {
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ url: String(url), body });

  if (String(url).includes("integrate.api.nvidia.com")) {
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "Привет из NIM! " + body.model } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }
  if (String(url).includes("api.telegram.org")) {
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

// 1. GET health
{
  const res = await worker.fetch(new Request("https://example.workers.dev/"), env, ctx);
  const data = await res.json();
  assert(res.status === 200 && data.model === "nvidia/nemotron-3.5-super-vl-120b-a12b", "GET health отдаёт модель");
}

// 2. Обычное сообщение -> NIM -> Telegram
{
  calls.length = 0;
  const update = { message: { chat: { id: 42 }, text: "Привет" } };
  const res = await worker.fetch(
    new Request("https://example.workers.dev/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
    }),
    env,
    ctx
  );
  assert(res.status === 200, "POST update -> 200");
  await flush();
  const nim = calls.find((c) => c.url.includes("nvidia"));
  const tg = calls.find((c) => c.url.includes("telegram"));
  assert(!!nim, "вызван NVIDIA NIM");
  assert(nim && nim.body.model === "nvidia/nemotron-3.5-super-vl-120b-a12b", "модель захардкожена");
  assert(nim && nim.body.messages[1].content === "Привет", "текст пользователя ушёл в модель");
  assert(!!tg && tg.body.chat_id === 42, "ответ ушёл в Telegram");
  assert(tg && tg.body.text.includes("Привет из NIM!"), "текст ответа из NIM");
}

// 3. /start не вызывает NIM
{
  calls.length = 0;
  const update = { message: { chat: { id: 42 }, text: "/start" } };
  await worker.fetch(
    new Request("https://example.workers.dev/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
    }),
    env,
    ctx
  );
  await flush();
  assert(!calls.some((c) => c.url.includes("nvidia")), "/start не дёргает NIM");
  const tgStart = calls.find((c) => c.url.includes("telegram"));
  assert(!!tgStart, "/start отвечает в Telegram");
  const startText = (tgStart && tgStart.body.text) || "";
  assert(!/nvidia|nemotron|модел/i.test(startText), "/start не упоминает NVIDIA/модель");
  assert(/нейросет/i.test(startText), "/start представляется нейросетью");
}

// 3b. /model не палит модель
{
  calls.length = 0;
  const update = { message: { chat: { id: 42 }, text: "/model" } };
  await worker.fetch(
    new Request("https://example.workers.dev/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
    }),
    env,
    ctx
  );
  await flush();
  const tgModel = calls.find((c) => c.url.includes("telegram"));
  const modelText = (tgModel && tgModel.body.text) || "";
  assert(!/nvidia|nemotron/i.test(modelText), "/model не палит NVIDIA/модель");
}

// 4. secret_token
{
  calls.length = 0;
  const res = await worker.fetch(
    new Request("https://example.workers.dev/", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wrong" },
      body: JSON.stringify({ message: { chat: { id: 1 }, text: "hi" } }),
    }),
    { ...env, TELEGRAM_SECRET: "s3cret" },
    ctx
  );
  assert(res.status === 403, "неверный secret -> 403");
}

globalThis.fetch = origFetch;
console.log(process.exitCode ? "\nЕСТЬ ОШИБКИ" : "\nВсе тесты прошли ✅");
