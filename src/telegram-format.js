/**
 * Markdown -> Telegram HTML и безопасная нарезка на части.
 *
 * Telegram поддерживает HTML-разметку: <b>, <i>, <code>, <pre>, <a>, <s>,
 * <blockquote>. Блоки <pre><code> в клиентах Telegram копируются одним тапом,
 * а на ответ можно повесить кнопку copy_text — она копирует текст в буфер.
 */

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Язык в class="language-..." — только безопасные символы.
function escapeAttr(s) {
  return String(s).replace(/[^a-zA-Z0-9_+#.-]/g, "");
}

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/** Превращает Markdown-ответ модели в разметку, которую понимает Telegram. */
export function markdownToTelegramHtml(md) {
  if (!md) return "";
  let s = String(md).replace(/\r\n?/g, "\n");

  // 1) Блоки кода ```lang ... ``` -> плейсхолдеры (содержимое экранируем позже)
  const blocks = [];
  s = s.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, function (_m, first, rest) {
    let lang = first.trim();
    let code = rest;
    // Однострочный ```code``` без строки языка.
    if (!code && lang) {
      code = lang;
      lang = "";
    }
    code = code.replace(/\n$/, "");
    blocks.push({ lang: lang, code: code });
    return "\u0000BLK" + (blocks.length - 1) + "\u0000";
  });

  // Экранируем всё остальное, чтобы HTML-парсер Telegram не ругался.
  s = escapeHtml(s);

  // 2) Инлайн-код `...` -> плейсхолдеры, чтобы * и _ внутри не стали курсивом.
  const inlines = [];
  s = s.replace(/`([^`\n]+)`/g, function (_m, code) {
    inlines.push(code);
    return "\u0000INC" + (inlines.length - 1) + "\u0000";
  });

  // 3) Ссылки [текст](https://...)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, function (_m, text, url) {
    return '<a href="' + url.replace(/"/g, "%22") + '">' + text + "</a>";
  });

  // 4) Заголовки ### -> жирная строка (заголовков в Telegram нет)
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, "<b>$1</b>");

  // 5) Цитаты (подряд идущие строки "> ..." -> один blockquote)
  s = s.replace(/(?:^&gt;[ \t]?.*(?:\n|$))+/gm, function (block) {
    const lines = block
      .replace(/\n$/, "")
      .split("\n")
      .map(function (l) {
        return l.replace(/^&gt;[ \t]?/, "");
      });
    return "<blockquote>" + lines.join("\n") + "</blockquote>\n";
  });

  // 6) Жирный
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  s = s.replace(/__([^_\n]+)__/g, "<b>$1</b>");

  // 7) Зачёркнутый
  s = s.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");

  // 8) Курсив (*текст* / _текст_), не трогая snake_case
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>");
  s = s.replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1<i>$2</i>");

  // Возвращаем инлайн-код.
  s = s.replace(/\u0000INC(\d+)\u0000/g, function (_m, i) {
    return "<code>" + inlines[+i] + "</code>";
  });

  // Возвращаем блоки кода как <pre><code> — их можно копировать одним тапом.
  s = s.replace(/\u0000BLK(\d+)\u0000/g, function (_m, i) {
    const b = blocks[+i];
    const cls = b.lang ? ' class="language-' + escapeAttr(b.lang) + '"' : "";
    return "<pre><code" + cls + ">" + escapeHtml(b.code) + "</code></pre>";
  });

  return s;
}

/**
 * Режет Telegram HTML на части <= limit, закрывая и открывая теги на границах.
 * Не разрезает суррогатные пары (эмодзи) и HTML-сущности.
 */
export function splitTelegramHtml(html, limit) {
  limit = limit || 4000;
  if (!html) return [];
  if (html.length <= limit) return [html];

  const tokens = html.split(/(<[^>]+>)/g).filter(function (t) {
    return t.length > 0;
  });
  const chunks = [];
  let buf = "";
  const stack = [];

  function reopen() {
    return stack
      .map(function (x) {
        return x.raw;
      })
      .join("");
  }
  function closeAll() {
    return stack
      .slice()
      .reverse()
      .map(function (x) {
        return "</" + x.tag + ">";
      })
      .join("");
  }
  function flush() {
    if (!buf) return;
    chunks.push(buf + closeAll());
    buf = reopen();
  }

  for (let ti = 0; ti < tokens.length; ti++) {
    const token = tokens[ti];
    if (token[0] === "<") {
      const closeMatch = /^<\/([a-zA-Z0-9]+)/.exec(token);
      const openMatch = /^<([a-zA-Z0-9]+)/.exec(token);
      if (closeMatch) {
        buf += token;
        const tag = closeMatch[1].toLowerCase();
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i].tag === tag) {
            stack.splice(i, 1);
            break;
          }
        }
      } else if (openMatch) {
        buf += token;
        const selfClosing = /\/>$/.test(token) || /^<(br|hr)\b/i.test(token);
        if (!selfClosing) stack.push({ tag: openMatch[1].toLowerCase(), raw: token });
      } else {
        buf += token;
      }
      continue;
    }

    let text = token;
    while (text.length > 0) {
      let room = limit - buf.length - closeAll().length;
      if (room <= 0) {
        flush();
        continue;
      }
      if (text.length <= room) {
        buf += text;
        break;
      }
      let cut = text.lastIndexOf("\n", room);
      if (cut < Math.floor(room * 0.5)) cut = text.lastIndexOf(" ", room);
      if (cut < Math.floor(room * 0.5)) cut = room;
      // Не разрезаем суррогатную пару (эмодзи).
      if (cut > 0 && cut <= text.length) {
        const code = text.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
      }
      // Не разрезаем HTML-сущность вроде &amp;.
      const amp = text.lastIndexOf("&", cut);
      if (amp !== -1 && cut - amp < 6 && text.indexOf(";", amp) >= cut) {
        cut = amp > 0 ? amp : cut;
      }
      if (cut <= 0) cut = room;
      buf += text.slice(0, cut);
      text = text.slice(cut).replace(/^\n/, "");
      flush();
    }
  }

  if (buf.trim().length > 0) chunks.push(buf + closeAll());
  return chunks.length ? chunks : [html];
}

/** HTML -> обычный текст (запасной вариант, если Telegram не принял разметку). */
export function telegramHtmlToPlain(html) {
  return decodeEntities(String(html).replace(/<[^>]+>/g, ""));
}

/** Первый блок кода из ответа — для кнопки «Скопировать код». */
export function extractFirstCodeBlock(md) {
  if (!md) return "";
  const m = /```([^\n`]*)\n?([\s\S]*?)```/.exec(String(md));
  if (!m) return "";
  let lang = m[1].trim();
  let code = m[2];
  if (!code && lang) {
    code = lang;
    lang = "";
  }
  return code.replace(/\n$/, "").trim();
}

/**
 * Кнопка copy_text копирует текст в буфер обмена (Telegram Bot API 7.4+).
 * Telegram ограничивает текст такой кнопки 256 символами.
 */
export function buildCopyMarkup(md) {
  const code = extractFirstCodeBlock(md);
  if (!code || code.length > 256) return undefined;
  return {
    inline_keyboard: [[{ text: "📋 Скопировать код", copy_text: { text: code } }]],
  };
}
