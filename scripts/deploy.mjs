#!/usr/bin/env node
/**
 * Деплой воркера в Cloudflare через REST API — без wrangler и node_modules.
 *
 * Требуется токен с правом "Workers Scripts: Edit" и аккаунт:
 *   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   (env или .dev.vars)
 *
 * Секреты воркера и токен бота берутся из .dev.vars:
 *   TELEGRAM_BOT_TOKEN, NVIDIA_API_KEY, TELEGRAM_SECRET
 * Адрес воркера: WORKER_URL в .dev.vars или флаг --url.
 *
 * Примеры:
 *   node scripts/deploy.mjs                       # код + секреты + вебхук
 *   node scripts/deploy.mjs --code-only           # только код
 *   node scripts/deploy.mjs --url https://...     # перепрописать вебхук
 */
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://api.cloudflare.com/client/v4";

const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const vars = await loadVars();
const token = vars.CLOUDFLARE_API_TOKEN;
const accountId = vars.CLOUDFLARE_ACCOUNT_ID;
const botToken = vars.TELEGRAM_BOT_TOKEN;
const workerUrl = opt("--url") || vars.WORKER_URL;
const codeOnly = has("--code-only");
const noWebhook = codeOnly || has("--no-webhook");

if (!token || !accountId) {
  fail("Нужны CLOUDFLARE_API_TOKEN и CLOUDFLARE_ACCOUNT_ID (env или .dev.vars)");
}

const { name, compatibilityDate, kvBindings } = await readWrangler();
log(`Воркер: ${name} (compatibility_date ${compatibilityDate})`);

log("1/3 Загружаю код...");
const deployed = await deployCode({ token, accountId, name, compatibilityDate, kvBindings });
log(`    ok: version ${deployed.id || "?"}, modified_on ${deployed.modified_on || "?"}`);

if (!codeOnly) {
  log("2/3 Обновляю секреты воркера...");
  for (const key of ["TELEGRAM_BOT_TOKEN", "NVIDIA_API_KEY", "TELEGRAM_SECRET"]) {
    if (!vars[key]) {
      log(`    ${key}: пропущен (нет значения)`);
      continue;
    }
    await putSecret({ token, accountId, name, key, value: vars[key] });
    log(`    ${key}: установлен`);
  }
}

if (!noWebhook) {
  if (!botToken) fail("Нет TELEGRAM_BOT_TOKEN для setWebhook");
  if (!workerUrl) fail("Укажи WORKER_URL в .dev.vars или флаг --url");
  log("3/3 Прописываю вебхук Telegram...");
  await setWebhook({ botToken, url: workerUrl, secret: vars.TELEGRAM_SECRET });
  const info = await telegram(botToken, "getWebhookInfo");
  const result = info.result || {};
  log(`    url: ${result.url}`);
  log(`    pending: ${result.pending_update_count}, last_error: ${result.last_error_message || "нет"}`);
}

log("Готово ✅");

/** .dev.vars + process.env (env важнее). Комментарии и пустые строки игнорируем. */
async function loadVars() {
  const vars = { ...process.env };
  const file = path.join(ROOT, ".dev.vars");
  if (!existsSync(file)) return vars;
  const raw = await readFile(file, "utf8");
  for (const line of raw.split("\n")) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const value = m[2].trim().replace(/^["']|["']$/g, "");
    if (!vars[m[1]]) vars[m[1]] = value;
  }
  return vars;
}

/** name, compatibility_date и KV-биндинги берём из wrangler.toml, чтобы не дублировать. */
async function readWrangler() {
  const raw = await readFile(path.join(ROOT, "wrangler.toml"), "utf8");
  const name = (raw.match(/^\s*name\s*=\s*"([^"]+)"/m) || [])[1];
  const compatibilityDate = (raw.match(/^\s*compatibility_date\s*=\s*"([^"]+)"/m) || [])[1];
  if (!name) fail("Не нашёл name в wrangler.toml");

  const kvBindings = [];
  const blocks = raw.split("[[kv_namespaces]]").slice(1);
  for (const block of blocks) {
    const section = block.split(/^\s*\[/m)[0];
    const binding = (section.match(/^\s*binding\s*=\s*"([^"]+)"/m) || [])[1];
    const id = (section.match(/^\s*id\s*=\s*"([^"]+)"/m) || [])[1];
    if (binding && id) kvBindings.push({ binding, id });
  }

  return { name, compatibilityDate: compatibilityDate || "2025-01-01", kvBindings };
}

async function deployCode({ token, accountId, name, compatibilityDate, kvBindings = [] }) {
  const code = await readFile(path.join(ROOT, "src/index.js"));
  const metadata = {
    main_module: "index.js",
    compatibility_date: compatibilityDate,
    observability: { enabled: true },
    bindings: kvBindings.map((kv) => ({
      type: "kv_namespace",
      name: kv.binding,
      namespace_id: kv.id,
    })),
  };
  const { body, contentType } = multipart(
    { metadata: JSON.stringify(metadata) },
    [{ field: "index.js", filename: "index.js", type: "application/javascript+module", content: code }]
  );
  const data = await request(`/accounts/${accountId}/workers/scripts/${name}`, {
    token,
    method: "PUT",
    headers: { "Content-Type": contentType },
    body,
  });
  return data || {};
}

async function putSecret({ token, accountId, name, key, value }) {
  await request(`/accounts/${accountId}/workers/scripts/${name}/secrets`, {
    token,
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: key, text: value, type: "secret_text" }),
  });
}

async function setWebhook({ botToken, url, secret }) {
  const body = new URLSearchParams({
    url: url.replace(/\/$/, "") + "/",
    allowed_updates: JSON.stringify(["message"]),
  });
  if (secret) body.set("secret_token", secret);
  const res = await httpRequest(`https://api.telegram.org/bot${botToken}/setWebhook`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const data = JSON.parse(res.body);
  if (!data.ok) fail("setWebhook: " + JSON.stringify(data));
}

async function telegram(botToken, method) {
  const res = await httpRequest(`https://api.telegram.org/bot${botToken}/${method}`);
  return JSON.parse(res.body);
}

async function request(pathname, { token, method = "GET", headers = {}, body } = {}) {
  const res = await httpRequest(API + pathname, {
    method,
    headers: { Authorization: "Bearer " + token, ...headers },
    body,
  });
  let data;
  try {
    data = JSON.parse(res.body);
  } catch {
    data = { raw: res.body.slice(0, 300) };
  }
  if (res.status < 200 || res.status >= 300 || data.success === false) {
    fail(`Cloudflare API ${res.status}: ${JSON.stringify(data.errors || data).slice(0, 500)}`);
  }
  return data.result;
}

/**
 * Свой HTTP-клиент вместо fetch: в Termux/Android Node висит на IPv6 до
 * api.cloudflare.com, поэтому принудительно идём по IPv4.
 */
function httpRequest(urlString, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const lib = url.protocol === "http:" ? http : https;
    const req = lib.request(
      {
        method,
        hostname: url.hostname,
        port: url.port || (url.protocol === "http:" ? 80 : 443),
        path: url.pathname + url.search,
        headers,
        family: 4,
        timeout: 45000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
        );
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout: " + url.hostname)));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function multipart(fields, files) {
  const boundary = "----nimtgbot" + Date.now().toString(16) + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
    );
  }
  for (const file of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n` +
          `Content-Type: ${file.type}\r\n\r\n`
      )
    );
    parts.push(file.content);
    parts.push(Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: "multipart/form-data; boundary=" + boundary };
}

function log(message) {
  console.log(message);
}

function fail(message) {
  console.error("ОШИБКА:", message);
  process.exit(1);
}
