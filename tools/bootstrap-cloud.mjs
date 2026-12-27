// Первичное наполнение общего облачного кэша MiniNews (Firestore ms-news/latest).
// Запускается один раз вручную: Node не знает CORS, качает RSS напрямую,
// категоризирует теми же правилами, что и приложение, и пишет в Firestore
// через REST API (анонимный вход identitytoolkit).
//
// Запуск: "C:\Users\IAMorozov\Documents\EnglishTrainer\tools\node\node.exe" tools\bootstrap-cloud.mjs

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FETCH_TIMEOUT_MS = 20000;
const MAX_ITEMS_PER_FEED = 120;

// ── Конфиг из файлов приложения ─────────────────────────────────────────
const feedsSrc = readFileSync(join(ROOT, "js", "feeds.js"), "utf8");
const configSrc = readFileSync(join(ROOT, "js", "firebase-config.js"), "utf8");
const FEEDS = (() => { const f = {}; new Function("o", feedsSrc + "; o.FEEDS=FEEDS; o.CATEGORIES=CATEGORIES;")(f); return f; })();
const FIREBASE_CONFIG = (() => { const f = {}; new Function("o", configSrc + "; o.FIREBASE_CONFIG=FIREBASE_CONFIG;")(f); return f; })();
const CATEGORIES = FEEDS.CATEGORIES;

// ── Парсинг RSS (без DOMParser — регэкспы) ──────────────────────────────
function tagText(itemXml, names) {
  for (const name of names) {
    const m = itemXml.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i"));
    if (m) return m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
  }
  return "";
}

function tagAttr(itemXml, tagName, attr) {
  const re = new RegExp("<" + tagName + "\\b[^>]*\\b" + attr + "=\"([^\"]+)\"", "i");
  const m = itemXml.match(re);
  if (m) return m[1];
  const m2 = itemXml.match(new RegExp("<" + tagName + "\\b[^>]*\\b" + attr + "='([^']+)'", "i"));
  return m2 ? m2[1] : "";
}

function stripHtml(html, maxLen) {
  const text = String(html).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const sp = cut.lastIndexOf(" ");
  return (sp > maxLen * 0.6 ? cut.slice(0, sp) : cut) + "…";
}

function normalizeLink(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    const keep = [];
    u.searchParams.forEach((v, k) => { if (!k.toLowerCase().startsWith("utm")) keep.push(k + "=" + v); });
    u.search = keep.length ? "?" + keep.join("&") : "";
    return u.toString();
  } catch { return url; }
}

function parseFeed(xmlText, feedName) {
  const items = [];
  const blocks = xmlText.match(/<item[\s\S]*?<\/item>/gi) || [];
  for (const block of blocks) {
    if (items.length >= MAX_ITEMS_PER_FEED) break;
    const title = tagText(block, ["title"]);
    const link = tagText(block, ["link"]) || tagText(block, ["guid"]);
    if (!title || !link) continue;
    const dateStr = tagText(block, ["pubDate", "dc:date"]);
    const ts = dateStr ? Date.parse(dateStr) : NaN;
    const cats = [];
    for (const m of block.matchAll(/<category(?:\s[^>]*)?>([\s\S]*?)<\/category>/gi)) {
      const v = m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
      if (v) cats.push(v);
    }
    let im = "";
    const encs = [...block.matchAll(/<enclosure\b[^>]*>/gi)];
    for (const e of encs) {
      const t = (e[0].match(/type="([^"]+)"/i) || ["", ""])[1].toLowerCase();
      const u = (e[0].match(/url="([^"]+)"/i) || ["", ""])[1];
      if (u && (t.startsWith("image") || /\.(png|jpe?g|gif|webp)/i.test(u))) { im = u; break; }
    }
    if (!im) {
      const media = block.match(/<(?:media:content|media:thumbnail)\b[^>]*url="([^"]+)"/i);
      if (media) im = media[1];
    }
    items.push({
      t: title,
      l: link,
      n: normalizeLink(link),
      d: isNaN(ts) ? Date.now() : ts,
      s: feedName,
      de: stripHtml(tagText(block, ["description"]), 240),
      im,
      cs: cats
    });
  }
  return items;
}

// ── Категоризация (та же логика, что в app.js) ──────────────────────────
function classify(item) {
  const tagsHay = item.cs.join(" ").toLowerCase();
  const textHay = (item.t + " " + item.de).toLowerCase();
  const out = ["main"];
  for (const cat of CATEGORIES) {
    if (cat.id === "main" || !cat.match) continue;
    const hay = tagsHay ? tagsHay : textHay;
    let hit = false, blocked = false;
    for (const m of cat.match) if (hay.includes(m)) { hit = true; break; }
    if (cat.exclude && tagsHay) {
      for (const x of cat.exclude) if (tagsHay.includes(x)) { blocked = true; break; }
    }
    if (hit && !blocked) out.push(cat.id);
  }
  return out;
}

// ── Загрузка лент ────────────────────────────────────────────────────────
async function fetchWithTimeout(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "Mozilla/5.0 MiniNews" } });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    return await resp.text();
  } finally {
    clearTimeout(timer);
  }
}

// ── Тексты статей (для чтения прямо в приложении) ───────────────────────
const ARTICLES_LIMIT = 60;  // сколько свежих статей заливать в облако за прогон
const DESC_LIMIT = 150;     // для скольких статей без описания добирать его из текста
const POOL = 6;             // параллельных загрузок

// HTML-страницы кэшируются: одна загрузка даёт и описание, и полный текст
const htmlCache = new Map();
async function fetchArticleHtml(url) {
  if (htmlCache.has(url)) return htmlCache.get(url);
  const html = await fetchWithTimeout(url);
  htmlCache.set(url, html);
  return html;
}

function stripTags(html) {
  return String(html)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, " ").trim();
}

function parseArticleText(htmlText) {
  let body = htmlText
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(nav|header|footer|aside|form|iframe|noscript)[\s\S]*?<\/\1>/gi, " ");
  const art = body.match(/<article[\s\S]*?<\/article>/i);
  if (art) body = art[0];
  const out = [];
  for (const m of body.matchAll(/<p[\s>][\s\S]*?<\/p>/gi)) {
    if (out.length >= 60) break;
    const t = stripTags(m[0]);
    if (t.length >= 40) out.push(t); // отсеиваем подписи и рекламу
  }
  if (!out.length) {
    // РИА Новости: абзацы — не <p>, а <div class="article__block" data-type="text">
    for (const m of body.matchAll(/<div class="article__block" data-type="text"><div class="article__text">([\s\S]*?)<\/div>/gi)) {
      if (out.length >= 60) break;
      const t = stripTags(m[1]);
      if (t.length >= 40) out.push(t);
    }
  }
  return out;
}

function articleDocId(url) {
  return url.replace(/^[a-z]+:\/\//i, "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 180);
}

async function fetchAndStoreArticle(item, idToken, base, key) {
  const docId = articleDocId(item.n);
  try {
    const html = await fetchArticleHtml(item.l);
    const paras = parseArticleText(html);
    if (!paras.length) return "пусто";
    const resp = await fetch(base + "/ms-article/" + docId + "?key=" + key, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
      body: JSON.stringify({
        fields: {
          url: { stringValue: item.n },
          text: { arrayValue: { values: paras.map((p) => ({ stringValue: p })) } },
          fetchedAt: { integerValue: String(Date.now()) }
        }
      })
    });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    return "ok(" + paras.length + ")";
  } catch (e) {
    return "fail: " + (e.message || e);
  }
}

async function main() {
  const results = await Promise.all(FEEDS.FEEDS.map(async (feed) => {
    try {
      const text = await fetchWithTimeout(feed.url);
      return parseFeed(text, feed.name);
    } catch (e) {
      console.error("FAIL " + feed.name + ": " + e.message);
      return [];
    }
  }));

  const merged = [];
  const seen = {};
  for (const feedItems of results) {
    for (const item of feedItems) {
      if (seen[item.n] || seen[item.t]) {
        // Считаем повторы — это признак «топа дня»
        // (дубликат может совпасть и по URL, и по заголовку)
        const kept = seen[item.n] || seen[item.t];
        if (kept && typeof kept === "object") kept.dc = (kept.dc || 0) + 1;
        continue;
      }
      seen[item.n] = item;
      seen[item.t] = item;
      item.k = classify(item);
      merged.push(item);
    }
  }
  merged.sort((a, b) => b.d - a.d);
  const items = merged.slice(0, 400);
  console.log("Собрано новостей: " + items.length);

  // ── Добор описаний: у Lenta/РИА/Ведомостей в RSS нет description —
  // берём первый абзац полной статьи (Node качает напрямую, без CORS)
  const noDesc = items.filter((it) => !it.de).slice(0, DESC_LIMIT);
  if (noDesc.length) {
    console.log("Добираю описания из статей: " + noDesc.length + " шт…");
    let idx = 0, got = 0;
    async function descWorker() {
      while (idx < noDesc.length) {
        const it = noDesc[idx++];
        try {
          const paras = parseArticleText(await fetchArticleHtml(it.l));
          if (paras.length) { it.de = stripHtml(paras[0], 240); got++; }
        } catch { /* нет описания — останется пустым */ }
      }
    }
    await Promise.all(Array.from({ length: POOL }, descWorker));
    console.log("Описаний добавлено: " + got + " из " + noDesc.length);
  }

  // ── Firestore REST: анонимный вход + запись ────────────────────────────
  const key = FIREBASE_CONFIG.FIREBASE_CONFIG.apiKey;
  const proj = FIREBASE_CONFIG.FIREBASE_CONFIG.projectId;

  const signUpResp = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=" + key, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ returnSecureToken: true })
  });
  if (!signUpResp.ok) throw new Error("signUp: HTTP " + signUpResp.status + " " + (await signUpResp.text()));
  const { idToken } = await signUpResp.json();

  const fetchedAt = Date.now();
  const itemFields = (it) => ({
    mapValue: {
      fields: {
        t: { stringValue: it.t },
        l: { stringValue: it.l },
        n: { stringValue: it.n },
        d: { integerValue: String(it.d) },
        s: { stringValue: it.s },
        de: { stringValue: it.de },
        im: { stringValue: it.im },
        cs: { arrayValue: { values: it.cs.map((v) => ({ stringValue: v })) } },
        k: { arrayValue: { values: it.k.map((v) => ({ stringValue: v })) } },
        dc: { integerValue: String(it.dc || 0) }
      }
    }
  });
  const body = {
    fields: {
      fetchedAt: { integerValue: String(fetchedAt) },
      items: { arrayValue: { values: items.map(itemFields) } }
    }
  };

  const base = "https://firestore.googleapis.com/v1/projects/" + proj + "/databases/(default)/documents";
  // Сначала создаём документ (его ещё нет), при 409 — обновляем
  let resp = await fetch(base + "/ms-news?documentId=latest&key=" + key, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
    body: JSON.stringify(body)
  });
  if (resp.status === 409) {
    resp = await fetch(base + "/ms-news/latest?key=" + key, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
      body: JSON.stringify(body)
    });
  }
  if (!resp.ok) throw new Error("firestore: HTTP " + resp.status + " " + (await resp.text()));
  console.log("Записано в Firestore: ms-news/latest, fetchedAt=" + new Date(fetchedAt).toLocaleString("ru-RU") + ", items=" + items.length);

  // ── Тексты свежих статей в ms-article/{id} ─────────────────────────────
  const fresh = items.slice(0, ARTICLES_LIMIT);
  console.log("Качаю тексты " + fresh.length + " свежих статей…");
  let ok = 0, aIdx = 0;
  async function artWorker() {
    while (aIdx < fresh.length) {
      const item = fresh[aIdx++];
      const r = await fetchAndStoreArticle(item, idToken, base, key);
      if (r.startsWith("ok")) ok++;
      else console.log("  " + r + " — " + item.n.slice(0, 60));
    }
  }
  await Promise.all(Array.from({ length: POOL }, artWorker));
  console.log("Текстов статей записано: " + ok + " из " + fresh.length);
}

main().catch((e) => {
  console.error("ОШИБКА: " + e.message);
  if (e.cause) console.error("причина: " + (e.cause.code || "") + " " + (e.cause.message || e.cause));
  process.exit(1);
});
