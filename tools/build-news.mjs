// Генератор data/news.json для «МиниСводок».
// Скачивает RSS-ленты напрямую (без CORS-прокси — это Node), парсит и
// складывает в формате, который читает js/app.js. Запускается по
// расписанию GitHub Actions и вручную: node tools/build-news.mjs
// Зависимостей нет — только стандартный fetch Node 18+.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Синхронно с js/feeds.js
const FEEDS = [
  { name: "Lenta", url: "https://lenta.ru/rss/news" },
  { name: "ТАСС", url: "https://tass.ru/rss/v2.xml" },
  { name: "РБК", url: "https://rssexport.rbc.ru/rbcnews/news/30/full.rss" },
  { name: "Коммерсантъ", url: "https://www.kommersant.ru/RSS/news.xml" },
  { name: "РИА Новости", url: "https://ria.ru/export/rss2/archive/index.xml" },
  { name: "Ведомости", url: "https://www.vedomosti.ru/rss/news" },
  { name: "Interfax", url: "https://www.interfax.ru/rss.asp" },
  { name: "RT на русском", url: "https://russian.rt.com/rss" }
];

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const MAX_ITEMS_PER_FEED = 120;

function decodeEntities(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#0?39;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

function tagText(block, name) {
  // Первое вхождение <name ...>...</name> (без вложенности — в RSS его нет)
  const m = block.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i"));
  return m ? decodeEntities(m[1]).replace(/\s+/g, " ").trim() : "";
}

function stripHtml(html, maxLen) {
  const text = String(html || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const sp = cut.lastIndexOf(" ");
  return (sp > maxLen * 0.6 ? cut.slice(0, sp) : cut) + "…";
}

// Мягкие переносы (U+00AD) в русских словах: простой слоговый принцип
// «гласная → согласная». Браузер разрывает слово по ним только на границе
// строки — выравнивание по ширине становится красивым во всех браузерах
// (стандартный hyphens:auto в настольном Chromium русских словарей не имеет).
const VOWELS = "аеёиоуыэюя";
function addSoftHyphens(text) {
  return String(text || "").replace(/[а-яё]{6,}/gi, (w) => {
    let out = "";
    for (let i = 0; i < w.length; i++) {
      const ch = w[i];
      out += ch;
      const low = ch.toLowerCase();
      const next = (w[i + 1] || "").toLowerCase();
      // точка переноса: после гласной перед согласной, по 2+ буквы с краёв
      if (VOWELS.includes(low) && next && !VOWELS.includes(next) &&
          i >= 1 && w.length - i - 1 >= 2) {
        out += "\u00AD";
      }
    }
    return out;
  });
}

function normalizeLink(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    const keep = [];
    u.searchParams.forEach((v, k) => {
      if (!k.toLowerCase().startsWith("utm")) keep.push(k + "=" + v);
    });
    u.search = keep.length ? "?" + keep.join("&") : "";
    return u.toString();
  } catch {
    return url;
  }
}

function firstImage(block) {
  const enc = block.match(/<enclosure\b[^>]*>/i);
  if (enc) {
    const u = (enc[0].match(/url="([^"]+)"/i) || [])[1];
    const t = ((enc[0].match(/type="([^"]+)"/i) || [])[1] || "").toLowerCase();
    if (u && (t.startsWith("image") || /\.(png|jpe?g|gif|webp)/i.test(u))) return decodeEntities(u);
  }
  const media = block.match(/<(?:media:content|media:thumbnail)\b[^>]*url="([^"]+)"/i);
  if (media) return decodeEntities(media[1]);
  return "";
}

function parseFeed(xml, feedName) {
  const blocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  const out = [];
  for (let i = 0; i < blocks.length && out.length < MAX_ITEMS_PER_FEED; i++) {
    const b = blocks[i];
    const title = tagText(b, "title");
    const link = tagText(b, "link") || tagText(b, "guid");
    if (!title || !link) continue;
    const dateStr = tagText(b, "pubDate") || tagText(b, "dc:date");
    let ts = dateStr ? Date.parse(dateStr) : NaN;
    if (isNaN(ts)) ts = Date.now() - i * 60000;
    const cats = [];
    const catRe = /<category(?:\s[^>]*)?>([\s\S]*?)<\/category>/gi;
    let cm;
    while ((cm = catRe.exec(b)) !== null) {
      const v = decodeEntities(cm[1]).replace(/\s+/g, " ").trim();
      if (v) cats.push(v);
    }
    out.push({
      t: title,
      l: link,
      n: normalizeLink(link),
      d: ts,
      s: feedName,
      de: stripHtml(tagText(b, "description"), 240),
      im: firstImage(b),
      cs: cats
    });
  }
  if (!out.length) throw new Error("empty feed");
  return out;
}

async function fetchFeed(feed) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const resp = await fetch(feed.url, {
      signal: ctrl.signal,
      headers: { "User-Agent": UA, "Accept": "application/rss+xml, application/xml, text/xml, */*" }
    });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    return parseFeed(await resp.text(), feed.name);
  } finally {
    clearTimeout(timer);
  }
}

const results = await Promise.allSettled(FEEDS.map(fetchFeed));
const ok = [];
const failed = [];
results.forEach((r, i) => {
  if (r.status === "fulfilled") ok.push(...r.value);
  else failed.push(FEEDS[i].name + ": " + r.reason.message);
});

if (!ok.length) {
  console.error("Ни одна лента не загрузилась:", failed.join("; "));
  process.exit(1);
}

// Дедупликация по ссылке, свежие вперёд
const seen = new Set();
const items = ok
  .sort((a, b) => b.d - a.d)
  .filter((it) => {
    if (seen.has(it.n)) return false;
    seen.add(it.n);
    return true;
  })
  .slice(0, 400);

// Дописываем тексты новостям, у которых лента не дала описания
// (Lenta отдаёт пустой CDATA, РИА — без тега description):
// тянем полный текст статьи со страницы, в крайнем случае og:description.
const TEXT_MAX = 1500; // потолок полного текста статьи в news.json

function extractArticleText(html) {
  // 1) Сайты с <article>: собираем абзацы <p>
  const zone = (html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) || [])[1] || "";
  let ps = [...zone.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => stripHtml(m[1], 1e9))
    .filter((p) => p.length > 40);
  // 2) РИА: абзацы лежат в div.article__block[data-type=text] > div.article__text
  if (!ps.length) {
    ps = [...html.matchAll(/<div class="article__block" data-type="text">\s*<div class="article__text">([\s\S]*?)<\/div>\s*<\/div>/g)]
      .map((m) => stripHtml(m[1], 1e9))
      .filter((p) => p.length > 40);
  }
  // 3) Остальные (Ведомости и т.п.): все <p> страницы — с более строгим
  //    порогом, чтобы не зацепить служебные абзацы
  if (!ps.length) {
    ps = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => stripHtml(m[1], 1e9))
      .filter((p) => p.length > 60);
  }
  return ps.join(" ");
}

function extractPageDescription(html) {
  const og = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i);
  const og2 = html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i);
  const md = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
  const md2 = html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i);
  return og || og2 || md || md2 ? (og || og2 || md || md2)[1] : "";
}

async function fetchPageText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const resp = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: { "User-Agent": UA, "Accept": "text/html,*/*" }
    });
    if (!resp.ok) return "";
    const html = await resp.text();
    const full = extractArticleText(html);
    if (full.length > 40) return stripHtml(full, TEXT_MAX);
    const desc = decodeEntities(extractPageDescription(html));
    return desc ? stripHtml(desc, 600) : "";
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function fillMissingDescriptions(items) {
  // Пустое описание или заглушка («Подробности читайте на …») — качаем текст
  const STUB = /^Подробност/i;
  const need = items.filter((it) => !it.de || it.de.length < 40 || STUB.test(it.de));
  if (!need.length) return 0;
  let filled = 0;
  const QUEUE = 10; // параллельных загрузок страниц
  let cursor = 0;
  async function worker() {
    while (cursor < need.length) {
      const it = need[cursor++];
      const text = await fetchPageText(it.n);
      // перезаписываем только если добыли больше, чем было
      if (text && text.length > it.de.length) { it.de = text; filled++; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(QUEUE, need.length) }, worker));
  return filled;
}

const filled = await fillMissingDescriptions(items);

// Мягкие переносы в заголовках и текстах — для красивой выключки
for (const it of items) {
  it.t = addSoftHyphens(it.t);
  if (it.de) it.de = addSoftHyphens(it.de);
}

const doc = { fetchedAt: Date.now(), items };
const outPath = join(root, "data", "news.json");
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(doc));

console.log(
  "OK: " + items.length + " новостей от " + (FEEDS.length - failed.length) + " из " + FEEDS.length +
  " лент; описаний дописано со страниц: " + filled + "; " + outPath
);
if (failed.length) console.log("Не удалось: " + failed.join("; "));
