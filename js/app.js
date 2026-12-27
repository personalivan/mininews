// MiniNews — весь код приложения.
// Поток: при открытии рисуем кэш из localStorage; если он не свежий —
// грузим RSS через rss2json, категоризируем и показываем.

"use strict";

(function () {
  // ── Константы ──────────────────────────────────────────────────────────
  var STORAGE_CACHE = "ms-cache-v1";   // { fetchedAt, items: [...] }
  var STORAGE_THEME = "ms-theme";      // "light" | "dark"
  var STORAGE_AUTO = "ms-auto";        // период автообновления, секунды (0 = выкл)
  var STORAGE_SRC = "ms-src";          // включённые источники: список имён из FEEDS
  var STORAGE_DAY = "ms-day";          // фильтр дней: "today" | "yesterday" | "week"
  var STORAGE_KEEP = "ms-keep";        // сколько дней хранить новости (ручной ввод в настройках)
  var STORAGE_VIEW = "ms-view";        // вид списка: null (плитка) | "compact" (строки)
  var DAY_MS = 24 * 60 * 60 * 1000;
  var DEFAULT_KEEP_DAYS = 7;
  var MAX_KEEP_DAYS = 14;
  var STALE_MS = 10 * 60 * 1000;       // повторная загрузка не чаще раза в 10 минут
  var FETCH_TIMEOUT_MS = 15000;
  var MAX_ITEMS_PER_FEED = 120;
  var MAX_ITEMS_PER_CATEGORY = 150;
  var APP_VERSION = "1.30";            // синхронно с versions.md и sw.js

  // ── DOM ────────────────────────────────────────────────────────────────
  var elList = document.getElementById("list");
  var elStatus = document.getElementById("status");
  var btnRefresh = document.getElementById("btn-refresh");
  var btnTheme = document.getElementById("btn-theme");
  var elProgress = document.getElementById("progress");
  var elProgressFill = document.getElementById("progress-fill");

  var state = {
    category: "main",
    day: "today",
    items: [],
    fetchedAt: 0,
    loading: false,
    failed: false
  };

  // ── Утилиты ────────────────────────────────────────────────────────────
  function storageGet(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (e) { return fallback; }
  }

  function storageSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* переполнение — молча */ }
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function normalizeLink(url) {
    try {
      var u = new URL(url);
      u.hash = "";
      // РБК/ТАСС иногда дублируют с трекинг-параметрами
      var keep = [];
      u.searchParams.forEach(function (v, k) {
        if (k.toLowerCase().indexOf("utm") !== 0) keep.push(k + "=" + v);
      });
      u.search = keep.length ? "?" + keep.join("&") : "";
      return u.toString();
    } catch (e) { return url; }
  }

  function relTime(ms) {
    var diff = Date.now() - ms;
    if (diff < 0) diff = 0;
    var min = Math.floor(diff / 60000);
    if (min < 1) return "только что";
    if (min < 60) return min + " мин назад";
    var h = Math.floor(min / 60);
    if (h < 24) return h + " ч назад";
    var d = new Date(ms);
    var opts = { day: "numeric", month: "short" };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
    return d.toLocaleDateString("ru-RU", opts);
  }

  // Дубли по названию: приводим заголовок к общей форме и оставляем первый
  // (в отсортированном списке первый — самый свежий)
  function normTitle(t) {
    return String(t).toLowerCase().replace(/\s+/g, " ").trim();
  }

  function dedupeByTitle(items) {
    var seen = {};
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var key = normTitle(items[i].t);
      if (!key) continue;
      if (seen[key] !== undefined) {
        // Считаем повторы — это признак «топа дня»
        var kept = seen[key] === true ? null : seen[key];
        if (kept) kept.dc = (kept.dc || 0) + 1;
        continue;
      }
      seen[key] = items[i];
      out.push(items[i]);
    }
    return out;
  }

  // ── Дни: границы суток, обрезка старого, подпись дня ──────────────────
  function startOfDay(ts) {
    var d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  // Срок хранения из настроек (1..14 дней, по умолчанию 7)
  function keepDays() {
    var n = storageGet(STORAGE_KEEP, DEFAULT_KEEP_DAYS);
    if (typeof n !== "number" || isNaN(n)) return DEFAULT_KEEP_DAYS;
    n = Math.floor(n);
    if (n < 1) return 1;
    if (n > MAX_KEEP_DAYS) return MAX_KEEP_DAYS;
    return n;
  }

  function pluralDays(n) {
    var d10 = n % 10, d100 = n % 100;
    if (d10 === 1 && d100 !== 11) return "день";
    if (d10 >= 2 && d10 <= 4 && (d100 < 12 || d100 > 14)) return "дня";
    return "дней";
  }

  // Начало периода хранения: (N-1)-й день назад включительно
  function weekStart() {
    return startOfDay(Date.now()) - (keepDays() - 1) * DAY_MS;
  }

  // Оставить новости не старше 7 дней
  function pruneDays(items) {
    var from = weekStart();
    return items.filter(function (it) { return it && it.t && it.l && (it.d || 0) >= from; });
  }

  function inDayRange(ts, dayKey) {
    var sod = startOfDay(Date.now());
    if (dayKey === "yesterday") return ts >= sod - DAY_MS && ts < sod;
    if (dayKey === "week") return ts >= weekStart();
    return ts >= sod; // today
  }

  function dayLabel(ts) {
    var sod = startOfDay(Date.now());
    var ds = startOfDay(ts);
    if (ds === sod) return "Сегодня";
    if (ds === sod - DAY_MS) return "Вчера";
    var d = new Date(ds);
    var opts = { day: "numeric", month: "long" };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
    return d.toLocaleDateString("ru-RU", opts);
  }

  // ── Основной канал: data/news.json из репозитория (тот же origin) ─────
  // Его собирает GitHub Actions (tools/build-news.mjs) по расписанию.
  // Запасной канал — rss2json, если news.json устарел или недоступен.
  var NEWS_JSON = "./data/news.json";
  var NEWS_JSON_MAX_AGE = 90 * 60 * 1000; // если старше — пробуем rss2json

  function readNewsJson() {
    return fetch(NEWS_JSON + "?t=" + Date.now())
      .then(function (resp) {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.json();
      })
      .then(function (j) {
        if (!j || !Array.isArray(j.items) || !j.items.length) return null;
        return { fetchedAt: j.fetchedAt || 0, items: j.items };
      })
      .catch(function () { return null; });
  }

  // ── Загрузка RSS через rss2json (запасной канал) ──────────────────────
  function delay(ms) {
    return new Promise(function (res) { setTimeout(res, ms); });
  }

  // rss2json с повторами: на 429 (лимит частоты) ждём подольше —
  // 5 с, затем 10 с; после трёх неудач лента пропускается
  function fetchViaJson(feedUrl, attempts, feedName) {
    var left = attempts === undefined ? 3 : attempts;
    return fetchText_timeout(RSS2JSON + encodeURIComponent(feedUrl))
      .then(function (json) { return parseRss2Json(json, feedName); })
      .catch(function (e) {
        if (left <= 0) return [];
        var wait = /429/.test(String(e && e.message)) ? (left === 3 ? 5000 : 10000) : 2000;
        return delay(wait).then(function () { return fetchViaJson(feedUrl, left - 1); });
      });
  }

  function fetchText_timeout(url) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, FETCH_TIMEOUT_MS);
    return fetch(url, { signal: ctrl.signal }).finally(function () { clearTimeout(timer); })
      .then(function (resp) {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.text();
      });
  }

  // ── Парсинг RSS ───────────────────────────────────────────────────────
  function firstTagText(parent, names) {
    for (var i = 0; i < names.length; i++) {
      var els = parent.getElementsByTagName(names[i]);
      if (els.length && els[0].textContent) return els[0].textContent.trim();
    }
    return "";
  }

  function firstImage(item) {
    var encs = item.getElementsByTagName("enclosure");
    for (var i = 0; i < encs.length; i++) {
      var t = (encs[i].getAttribute("type") || "").toLowerCase();
      var u = encs[i].getAttribute("url");
      if (u && (t.indexOf("image") === 0 || /\.(png|jpe?g|gif|webp)/i.test(u))) return u;
    }
    var media = item.getElementsByTagName("media:content");
    if (!media.length) media = item.getElementsByTagName("media:thumbnail");
    for (var j = 0; j < media.length; j++) {
      var mu = media[j].getAttribute("url");
      if (mu) return mu;
    }
    return "";
  }

  function stripHtml(html, maxLen) {
    var div = document.createElement("div");
    div.innerHTML = html;
    var text = (div.textContent || "").replace(/\s+/g, " ").trim();
    if (text.length <= maxLen) return text;
    var cut = text.slice(0, maxLen);
    var sp = cut.lastIndexOf(" ");
    return (sp > maxLen * 0.6 ? cut.slice(0, sp) : cut) + "…";
  }

  function parseFeed(xmlText, feedName) {
    var doc = new DOMParser().parseFromString(xmlText, "text/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error("bad xml");
    var items = doc.getElementsByTagName("item");
    if (!items.length) throw new Error("empty feed");
    var out = [];
    for (var i = 0; i < items.length && out.length < MAX_ITEMS_PER_FEED; i++) {
      var it = items[i];
      var title = firstTagText(it, ["title"]);
      var link = firstTagText(it, ["link", "guid"]);
      if (!title || !link) continue;
      var dateStr = firstTagText(it, ["pubDate", "dc:date"]);
      var ts = dateStr ? Date.parse(dateStr) : NaN;
      // Категории источника (может быть несколько)
      var cats = [];
      var catEls = it.getElementsByTagName("category");
      for (var c = 0; c < catEls.length; c++) {
        var v = (catEls[c].textContent || "").trim();
        if (v) cats.push(v);
      }
      out.push({
        t: title,
        l: link,
        n: normalizeLink(link),
        d: isNaN(ts) ? Date.now() - i * 60000 : ts,
        s: feedName,
        de: stripHtml(firstTagText(it, ["description"]), 240),
        im: firstImage(it),
        cs: cats
      });
    }
    return out;
  }

  // Парсер ответа rss2json: RSS уже сконвертирован в JSON (с CORS-заголовками)
  function parseRss2Json(jsonText, feedName) {
    var data;
    try { data = JSON.parse(jsonText); } catch (e) { return []; }
    if (!data || data.status !== "ok" || !data.items) return [];
    var out = [];
    for (var i = 0; i < data.items.length && out.length < MAX_ITEMS_PER_FEED; i++) {
      var it = data.items[i];
      if (!it.title || !it.link) continue;
      // pubDate вида "2026-12-27 11:10:24" (UTC) — Safari требует T и Z
      var ds = String(it.pubDate || "").replace(" ", "T");
      if (ds && !/(Z|[+-]\d\d:?\d\d)$/.test(ds)) ds += "Z";
      var ts = Date.parse(ds);
      var im = it.thumbnail || (it.enclosure && it.enclosure.link) || "";
      out.push({
        t: it.title,
        l: it.link,
        n: normalizeLink(it.link),
        d: isNaN(ts) ? Date.now() - i * 60000 : ts,
        s: feedName || "",
        de: stripHtml(it.description || "", 240),
        im: im,
        cs: it.categories || []
      });
    }
    return out;
  }

  // ── Категоризация ─────────────────────────────────────────────────────
  // item.cs (теги источника) приоритетнее; при пустых тегах ищем по title+desc.
  function classify(item) {
    var tagsHay = item.cs.join(" ").toLowerCase();
    var textHay = (item.t + " " + item.de).toLowerCase();
    var out = ["main"];
    for (var i = 0; i < CATEGORIES.length; i++) {
      var cat = CATEGORIES[i];
      if (cat.id === "main" || !cat.match) continue;
      var hay = tagsHay ? tagsHay : textHay;
      var hit = false, blocked = false;
      for (var m = 0; m < cat.match.length; m++) {
        if (hay.indexOf(cat.match[m]) !== -1) { hit = true; break; }
      }
      if (cat.exclude && tagsHay) {
        for (var x = 0; x < cat.exclude.length; x++) {
          if (tagsHay.indexOf(cat.exclude[x]) !== -1) { blocked = true; break; }
        }
      }
      if (hit && !blocked) out.push(cat.id);
    }
    return out;
  }

  // ── Кэш ───────────────────────────────────────────────────────────────
  function loadCache() {
    var c = storageGet(STORAGE_CACHE, null);
    if (c && Array.isArray(c.items)) {
      state.items = dedupeByTitle(pruneDays(c.items));
      state.fetchedAt = c.fetchedAt || 0;
      return state.items.length > 0;
    }
    return false;
  }

  function saveCache() {
    // Не храним старше 7 дней и обрезаем самые старые сверх лимита
    var sorted = pruneDays(state.items).sort(function (a, b) { return b.d - a.d; }).slice(0, 400);
    storageSet(STORAGE_CACHE, { fetchedAt: state.fetchedAt, items: sorted });
  }

  // ── Прогрессбар загрузки новостей ─────────────────────────────────────
  var progressHideTimer = null;

  function showProgressIndeterminate() {
    clearTimeout(progressHideTimer);
    elProgress.hidden = false;
    elProgress.classList.add("active");
    elProgressFill.style.width = "";
  }

  function setProgress(done, total) {
    if (elProgress.hidden) elProgress.hidden = false;
    elProgress.classList.remove("active");
    elProgressFill.style.width = (total ? Math.round(done / total * 100) : 0) + "%";
  }

  function finishProgress() {
    elProgress.classList.remove("active");
    elProgressFill.style.width = "100%";
    progressHideTimer = setTimeout(function () {
      elProgress.hidden = true;
      elProgressFill.style.width = "0%";
    }, 600);
  }

  // ── Обновление ────────────────────────────────────────────────────────
  function fmtTime(ms) {
    return new Date(ms).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  }

  function fetchAll() {
    if (state.loading) return;
    if (enabledCount(enabledSources()) === 0) {
      setStatus("Выберите хотя бы один источник в настройках");
      return;
    }
    state.loading = true;
    state.failed = false;
    btnRefresh.classList.add("spin");
    // Если на экране ещё splash (в т.ч. с текстом неудачи) — перерисовываем
    // его со спиннером, чтобы текст ошибки не висел во время загрузки
    if (!state.fetchedAt && !state.items.length) render();
    setStatus(state.fetchedAt ? "Обновляем…" : "Загрузка…");
    showProgressIndeterminate();

    // 1. Свежий news.json (пайплайн GitHub Actions) — показываем сразу
    readNewsJson().then(function (tape) {
      if (tape && Date.now() - tape.fetchedAt < STALE_MS) {
        state.loading = false;
        btnRefresh.classList.remove("spin");
        if (adoptTape(tape)) {
          setStatus("Обновлено в " + fmtTime(state.fetchedAt));
          finishProgress();
          return;
        }
      }
      // 2. Иначе — rss2json; при неудаче откат на news.json/кэш
      fetchFromJson(tape);
    });
  }

  // Принять готовую ленту (news.json), отфильтровав по включённым источникам
  function adoptTape(tape) {
    var srcMap = enabledSources();
    var items = tape.items.filter(function (it) {
      return it && it.t && it.l && srcMap[it.s] !== false;
    }).map(function (it) {
      if (!it.k) it.k = classify(it);
      return it;
    });
    if (!items.length) return false;
    state.items = dedupeByTitle(pruneDays(items));
    state.fetchedAt = tape.fetchedAt || Date.now();
    saveCache();
    render();
    return state.items.length > 0;
  }

  function fetchFromJson(tape) {
    var srcMap = enabledSources();
    var feeds = FEEDS.filter(function (f) { return srcMap[f.name]; });
    var total = feeds.length;
    var done = 0;
    setProgress(0, total);
    var jobs = feeds.map(function (feed, idx) {
      // Единственный канал — rss2json; запросы разносим на 1.2 с,
      // чтобы не упереться в лимит частоты (429)
      return delay(idx * 1200)
        .then(function () { return fetchViaJson(feed.url, undefined, feed.name); })
        .then(function (items) {
          for (var j = 0; j < items.length; j++) items[j].s = feed.name;
          return items;
        })
        .catch(function () { return []; }) // упавшая лента не роняет остальные
        .then(function (feedItems) {
          done++;
          setProgress(done, total);
          return feedItems;
        });
    });

    Promise.all(jobs).then(function (results) {
      var merged = [];
      var seenLink = {};
      results.forEach(function (feedItems) {
        feedItems.forEach(function (item) {
          if (seenLink[item.n]) return;
          seenLink[item.n] = true;
          item.k = classify(item);
          merged.push(item);
        });
      });
      merged.sort(function (a, b) { return b.d - a.d; });
      merged = dedupeByTitle(merged);
      merged = pruneDays(merged);

      state.loading = false;
      btnRefresh.classList.remove("spin");

      if (merged.length) {
        // Ленты, не дошедшие из-за лимита rss2json, дополняем из прежней
        // ленты (свежие загруженные имеют приоритет при дедупликации)
        var prev = (state.items || []).filter(function (it) {
          return it && it.d && (Date.now() - it.d) < 36 * 3600000;
        });
        if (prev.length) {
          merged = dedupeByTitle(merged.concat(prev));
          merged.sort(function (a, b) { return b.d - a.d; });
          merged = pruneDays(merged);
        }
        state.items = merged;
        state.fetchedAt = Date.now();
        saveCache();
        render();
        setStatus("Обновлено в " + fmtTime(state.fetchedAt));
        finishProgress();
        return;
      }
      // rss2json не сработал — откат на news.json (пусть и постарее) и локальный кэш
      finishProgress();
      if (tape && adoptTape(tape)) {
        var tapeAge = Date.now() - tape.fetchedAt;
        setStatus(tapeAge >= NEWS_JSON_MAX_AGE
          ? "Свежих источников нет — сводка от " + fmtTime(tape.fetchedAt)
          : "Обновлено в " + fmtTime(state.fetchedAt));
      } else if (state.fetchedAt && state.items.length) {
        setStatus("Не удалось обновиться — показан кэш от " + fmtTime(state.fetchedAt));
      } else {
        state.failed = true;
        setStatus("Не удалось загрузить новости");
        render(); // убираем крутящийся splash, показываем ошибку
      }
    });
  }

  // ── Рендер ────────────────────────────────────────────────────────────
  var elDetail = document.getElementById("detail");
  var elDetailSheet = elDetail.querySelector(".detail-sheet");
  var elDetailScroll = elDetail.querySelector(".detail-scroll");
  var detailState = { items: [], token: 0, articles: {}, pending: {}, cur: 0 };
  var swipeStart = null;

  function cardHtml(item, i) {
    // Блок картинки рисуем всегда — без неё ставим плейсхолдер,
    // чтобы карточки в ряду не «прыгали» по верстке
    var img = item.im
      ? '<div class="card-img"><img loading="lazy" src="' + esc(item.im) + '" alt="" ' +
        'onerror="this.remove();this.parentNode.classList.add(\'card-img--empty\')"></div>'
      : '<div class="card-img card-img--empty"></div>';
    return '<article class="card' + (item.dc ? ' card--top' : '') + '" data-i="' + i + '">' + img +
      '<div class="card-body">' +
        '<div class="card-meta"><span class="card-src">' + esc(item.s) + '</span>' +
        '<span class="card-time">' + relTime(item.d) + '</span></div>' +
        '<h2 class="card-title">' + esc(item.t) + '</h2>' +
        // Описание всегда в разметке (даже пустое) — резервирует 2 строки,
        // чтобы высота карточки не зависела от наличия текста
        '<p class="card-desc">' + esc(item.de || "") + '</p>' +
      '</div></article>';
  }

  // Компактный режим: строки вместо плитки (картинка справа, 1-2 строки текста)
  function compactMode() {
    return storageGet(STORAGE_VIEW, null) === "compact";
  }

  function rowHtml(item, i) {
    var img = item.im
      ? '<div class="row-img"><img loading="lazy" src="' + esc(item.im) + '" alt="" ' +
        'onerror="this.remove();this.parentNode.classList.add(\'row-img--empty\')"></div>'
      : '<div class="row-img row-img--empty"></div>';
    return '<article class="row' + (item.dc ? ' row--top' : '') + '" data-i="' + i + '">' +
      '<div class="row-body">' +
        '<div class="card-meta"><span class="card-src">' + esc(item.s) + '</span>' +
        '<span class="card-time">' + relTime(item.d) + '</span></div>' +
        '<h2 class="row-title">' + esc(item.t) + '</h2>' +
      '</div>' + img + '</article>';
  }

  // Приветственный экран при самом первом запуске (данных ещё нет)
  function splashHtml() {
    // Спиннер по умолчанию (загрузка ещё не завершена); кнопка «Обновить» —
    // только если загрузка реально провалилась (state.failed)
    var spin = state.failed
      ? refreshBtnHtml()
      : '<div class="splash-spin"><span class="spinner"></span>Загружаем новости…</div>';
    return '<div class="splash">' +
      '<div class="splash-logo">Mini<span>News</span></div>' +
      '<p class="splash-desc">Свежие новости по темам: Главное, Россия, Мир, Бизнес, ' +
      'Технологии, Спорт, Наука, Культура — из ' + FEEDS.length + ' источников. ' +
      'Читать можно прямо в приложении, без перехода на сайты.</p>' +
      spin + '</div>';
  }

  var REFRESH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';

  var CLOUD_OFF_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M22.61 16.95A5 5 0 0 0 18 10h-1.26A8 8 0 0 0 3 8.5"/><path d="M3 3l18 18"/></svg>';

  var CALENDAR_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>';

  // Пилюля «Обновить» для пустых состояний (обрабатывается в elList click)
  function refreshBtnHtml() {
    return '<button type="button" class="empty-btn" data-refresh>' + REFRESH_SVG + 'Обновить</button>';
  }

  // Красивое пустое состояние по центру: без данных вообще — с кнопкой,
  // пустой фильтр (день/источник) — с подсказкой
  function emptyHtml(noData) {
    return '<div class="empty">' +
      '<div class="empty-ic">' + (noData ? CLOUD_OFF_SVG : CALENDAR_SVG) + '</div>' +
      '<p class="empty-title">' + (noData ? "Новости не загружены" : "За этот день новостей нет") + '</p>' +
      '<p class="empty-sub">' +
        (noData ? "Проверьте подключение к интернету и попробуйте ещё раз"
                : "Попробуйте выбрать другой день или источник") + '</p>' +
      (noData ? refreshBtnHtml() : "") +
      '</div>';
  }

  function render() {
    var catId = state.category;
    var srcMap = enabledSources();
    var items = state.items.filter(function (it) {
      return it.k.indexOf(catId) !== -1 && srcMap[it.s] !== false && inDayRange(it.d || 0, state.day);
    }).sort(function (a, b) { return b.d - a.d; }).slice(0, MAX_ITEMS_PER_CATEGORY);
    detailState.items = items;
    if (!items.length) {
      if (!state.items.length && !state.fetchedAt) {
        elList.innerHTML = splashHtml();
        return;
      }
      elList.innerHTML = emptyHtml(!state.items.length);
      return;
    }
    // Группируем по дням с заголовками (данные отсортированы по времени)
    var compact = compactMode();
    elList.classList.toggle("list--compact", compact);
    var build = compact ? rowHtml : cardHtml;
    var html = "";
    var lastDay = null;
    for (var i = 0; i < items.length; i++) {
      var ds = startOfDay(items[i].d || 0);
      if (ds !== lastDay) {
        html += '<div class="day-head">' + esc(dayLabel(items[i].d || 0)) + '</div>';
        lastDay = ds;
      }
      html += build(items[i], i);
    }
    elList.innerHTML = html;
  }

  // ── Просмотр новости (sheet внутри приложения, с текстом статьи) ──────
  var elDetailText = document.getElementById("detail-text");
  var elDetailState = document.getElementById("detail-state");

  function setDetailState(html) { elDetailState.innerHTML = html; }

  // Полный текст статей не загружаем: его каналы (XML-прокси и общий
  // облачный кэш статей) удалены — в шторке показывается описание из RSS.

  function showArticle(paras) {
    elDetailText.innerHTML = paras.length
      ? paras.map(function (p) { return "<p>" + esc(p) + "</p>"; }).join("")
      : "";
    setDetailState(paras.length ? "" : "Полный текст недоступен — показано описание.");
  }

  function openDetail(i) {
    var it = detailState.items[i];
    if (!it) return;
    detailState.cur = i;
    var token = ++detailState.token;
    var img = document.getElementById("detail-img");
    img.classList.toggle("hidden", !it.im);
    img.innerHTML = it.im ? '<img src="' + esc(it.im) + '" alt="" onerror="this.parentNode.classList.add(\'hidden\')">' : "";
    document.getElementById("detail-src").textContent = it.s;
    document.getElementById("detail-time").textContent = relTime(it.d);
    document.getElementById("detail-title").textContent = it.t;
    document.getElementById("detail-desc").textContent = it.de || "";
    elDetailText.innerHTML = "";
    elDetail.hidden = false;
    document.body.classList.add("locked");
  }

  function closeDetail() {
    detailState.token++; // отменяем фоновую загрузку текста
    elDetail.hidden = true;
    elDetailSheet.style.transform = "";
    document.body.classList.remove("locked");
  }

  // Свайпы: вниз — закрыть шторку, влево/вправо — следующая/предыдущая новость
  function navigateDetail(step) {
    var next = (detailState.cur || 0) + step;
    if (next < 0 || next >= detailState.items.length) return;
    openDetail(next);
  }

  var swipeStart = null;
  elDetail.addEventListener("touchstart", function (e) {
    swipeStart = {
      x: e.touches[0].clientX,
      y: e.touches[0].clientY,
      atTop: elDetailScroll.scrollTop <= 0
    };
  }, { passive: true });

  elDetail.addEventListener("touchmove", function (e) {
    if (!swipeStart) return;
    var dy = e.touches[0].clientY - swipeStart.y;
    var dx = e.touches[0].clientX - swipeStart.x;
    if (swipeStart.atTop && dy > 0 && Math.abs(dy) > Math.abs(dx)) {
      elDetailSheet.style.transform = "translateY(" + dy + "px)";
      e.preventDefault();
    }
  }, { passive: false });

  elDetail.addEventListener("touchend", function (e) {
    if (!swipeStart) return;
    var dy = e.changedTouches[0].clientY - swipeStart.y;
    var dx = e.changedTouches[0].clientX - swipeStart.x;
    elDetailSheet.style.transform = "";
    swipeStart = null;
    if (dy > 0 && Math.abs(dy) > Math.abs(dx)) {
      if (dy > 120) closeDetail();
      return;
    }
    if (Math.abs(dx) > 80 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      navigateDetail(dx < 0 ? 1 : -1);
    }
  });

  function navigateDetail(step) {
    if (elDetail.hidden) return;
    var next = (detailState.cur || 0) + step;
    if (next < 0 || next >= detailState.items.length) return;
    openDetail(next);
  }

  elList.addEventListener("click", function (e) {
    // Кнопка «Обновить» в пустых состояниях и на splash с ошибкой
    if (e.target.closest("[data-refresh]")) {
      fetchAll();
      return;
    }
    var card = e.target.closest(".card, .row");
    if (!card) return;
    openDetail(parseInt(card.getAttribute("data-i"), 10));
  });

  elDetail.addEventListener("click", function (e) {
    if (e.target.closest("[data-close]")) closeDetail();
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      closeMenus();
      if (!elDetail.hidden) closeDetail();
      if (!elSettings.hidden) closeSettings();
    }
  });

  // ── Настройки: период автообновления (кастомный выпадающий список) ────
  var elSettings = document.getElementById("settings");
  var ddAuto = document.getElementById("dd-auto");
  var elAutoBtn = document.getElementById("auto-btn");
  var elAutoLabel = document.getElementById("auto-label");
  var elAutoMenu = document.getElementById("auto-menu");
  var elSrcOpts = document.getElementById("src-opts");
  var elKeepInput = document.getElementById("keep-input");
  var elCompactToggle = document.getElementById("compact-toggle");
  var elSetVersion = document.getElementById("set-version");
  var autoTimer = null;

  elSetVersion.textContent = "МиниСводки · версия " + APP_VERSION;

  var AUTO_OPTIONS = [
    { sec: 0, text: "Выключено" },
    { sec: 60, text: "Каждую минуту" },
    { sec: 300, text: "Каждые 5 минут" },
    { sec: 900, text: "Каждые 15 минут" },
    { sec: 1800, text: "Каждые 30 минут" },
    { sec: 3600, text: "Каждый час" }
  ];

  function autoText(sec) {
    for (var i = 0; i < AUTO_OPTIONS.length; i++) {
      if (AUTO_OPTIONS[i].sec === sec) return AUTO_OPTIONS[i].text;
    }
    return "Выключено";
  }

  function autoPeriod() {
    var p = storageGet(STORAGE_AUTO, 0);
    return (typeof p === "number" && p >= 0) ? p : 0;
  }

  function startAuto() {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    var p = autoPeriod();
    if (p > 0) autoTimer = setInterval(fetchAll, p * 1000);
  }

  // ── Источники: какие ленты качать и показывать ────────────────────────
  function enabledSources() {
    var saved = storageGet(STORAGE_SRC, null);
    if (!Array.isArray(saved)) {
      var all = {};
      FEEDS.forEach(function (f) { all[f.name] = true; });
      return all;
    }
    var map = {};
    FEEDS.forEach(function (f) { map[f.name] = saved.indexOf(f.name) !== -1; });
    return map;
  }

  function enabledCount(srcMap) {
    var n = 0;
    for (var k in srcMap) if (srcMap[k]) n++;
    return n;
  }

  function renderSrcOpts() {
    var cur = enabledSources();
    elSrcOpts.innerHTML = FEEDS.map(function (f) {
      return '<label class="set-row"><span class="set-name">' + esc(f.name) + '</span>' +
        '<span class="switch"><input type="checkbox" data-src="' + esc(f.name) + '"' +
        (cur[f.name] ? " checked" : "") + ' aria-label="' + esc(f.name) + '"><i></i></span></label>';
    }).join("");
  }

  elSrcOpts.addEventListener("change", function (e) {
    var box = e.target.closest("input[type=checkbox]");
    if (!box) return;
    var cur = enabledSources();
    cur[box.getAttribute("data-src")] = box.checked;
    if (enabledCount(cur) === 0) {
      // нельзя выключить всё — возвращаем галочку
      box.checked = true;
      cur[box.getAttribute("data-src")] = true;
      setStatus("Нужен хотя бы один источник");
      return;
    }
    saveSources(cur);
  });

  // Сохранить набор источников, перерисовать ленту и синхронизировать фильтры
  function saveSources(srcMap) {
    var on = [];
    FEEDS.forEach(function (f) { if (srcMap[f.name]) on.push(f.name); });
    storageSet(STORAGE_SRC, on.length === FEEDS.length ? null : on);
    render();
    syncFilters();
  }

  // Компактный режим списка: переключатель в настройках
  elCompactToggle.addEventListener("change", function () {
    storageSet(STORAGE_VIEW, elCompactToggle.checked ? "compact" : null);
    render();
  });

  // Кастомный список автообновления: меню + выбор периода
  function syncAuto() {
    elAutoLabel.textContent = autoText(autoPeriod());
    elAutoMenu.innerHTML = AUTO_OPTIONS.map(function (o) {
      return '<button type="button" class="dd-opt' + (o.sec === autoPeriod() ? " active" : "") +
        '" data-sec="' + o.sec + '" role="option">' + esc(o.text) + CHECK_SVG + '</button>';
    }).join("");
  }

  elAutoBtn.addEventListener("click", function (e) {
    e.stopPropagation();
    syncAuto();
    toggleMenu(ddAuto, elAutoMenu, elAutoBtn);
  });

  elAutoMenu.addEventListener("click", function (e) {
    var opt = e.target.closest(".dd-opt");
    if (!opt) return;
    var sec = parseInt(opt.getAttribute("data-sec"), 10) || 0;
    storageSet(STORAGE_AUTO, sec);
    startAuto();
    elAutoLabel.textContent = autoText(sec);
    closeMenus();
    setStatus(sec > 0
      ? "Автообновление: каждые " + (sec === 60 ? "минуту" : (sec / 60) + " мин")
      : "Автообновление выключено");
  });

  // Ручной ввод срока хранения: обрезаем кэш и обновляем подпись периода
  elKeepInput.addEventListener("change", function () {
    var v = parseInt(elKeepInput.value, 10);
    if (isNaN(v) || v < 1) v = 1;
    if (v > MAX_KEEP_DAYS) v = MAX_KEEP_DAYS;
    elKeepInput.value = v;
    storageSet(STORAGE_KEEP, v);
    state.items = pruneDays(state.items);
    saveCache();
    syncFilters();
    render();
    setStatus("Хранение: " + v + " " + pluralDays(v));
  });

  function openSettings() {
    syncAuto();
    elKeepInput.value = String(keepDays());
    renderSrcOpts();
    elSettings.hidden = false;
    document.body.classList.add("locked");
  }

  function closeSettings() {
    elSettings.hidden = true;
    document.body.classList.remove("locked");
  }

  elSettings.addEventListener("click", function (e) {
    if (e.target.closest("[data-close]")) closeSettings();
  });

  document.getElementById("btn-settings").addEventListener("click", function () {
    // Повторное нажатие закрывает настройки
    if (elSettings.hidden) openSettings();
    else closeSettings();
  });

  var statusTimer = null;
  function setStatus(text) {
    elStatus.textContent = text;
    // Тост показывается и скрывается через 5 секунд
    elStatus.parentNode.classList.remove("toast--hidden");
    clearTimeout(statusTimer);
    statusTimer = setTimeout(function () {
      elStatus.parentNode.classList.add("toast--hidden");
    }, 5000);
  }

  // Иконки категорий больше не используются — фильтры переехали в селекты.

  function selectCategory(catId) {
    state.category = catId;
    syncFilters();
    render();
  }

  // ── Фильтры: два кастомных выпадающих списка в шапке ──────────────────
  var ddCat = document.getElementById("dd-cat");
  var ddSrc = document.getElementById("dd-src");
  var elCatBtn = document.getElementById("cat-btn");
  var elCatLabel = document.getElementById("cat-label");
  var elCatMenu = document.getElementById("cat-menu");
  var elSrcBtn = document.getElementById("src-btn");
  var elSrcLabel = document.getElementById("src-label");
  var elSrcMenu = document.getElementById("src-menu");
  var ddDay = document.getElementById("dd-day");
  var elDayBtn = document.getElementById("day-btn");
  var elDayLabel = document.getElementById("day-label");
  var elDayMenu = document.getElementById("day-menu");

  var DAY_OPTIONS = [
    { key: "today", text: "Сегодня" },
    { key: "yesterday", text: "Вчера" },
    { key: "week", text: "" } // подпись строится от срока хранения в настройках
  ];

  function dayOptionText(key) {
    if (key === "week") {
      var n = keepDays();
      return n + " " + pluralDays(n);
    }
    return key === "yesterday" ? "Вчера" : "Сегодня";
  }

  var CHECK_SVG = '<svg class="ck" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';

  function closeMenus() {
    ddCat.classList.remove("open");
    ddSrc.classList.remove("open");
    ddDay.classList.remove("open");
    ddAuto.classList.remove("open");
    elCatMenu.hidden = true;
    elSrcMenu.hidden = true;
    elDayMenu.hidden = true;
    elAutoMenu.hidden = true;
    elCatBtn.setAttribute("aria-expanded", "false");
    elSrcBtn.setAttribute("aria-expanded", "false");
    elDayBtn.setAttribute("aria-expanded", "false");
    elAutoBtn.setAttribute("aria-expanded", "false");
  }

  function toggleMenu(dd, menu, btn) {
    var opening = !dd.classList.contains("open");
    closeMenus();
    if (opening) {
      dd.classList.add("open");
      menu.hidden = false;
      btn.setAttribute("aria-expanded", "true");
    }
  }

  function catTitle(id) {
    for (var i = 0; i < CATEGORIES.length; i++) {
      if (CATEGORIES[i].id === id) return CATEGORIES[i].title;
    }
    return "Главное";
  }

  function currentSourceKey() {
    var cur = enabledSources();
    var on = FEEDS.filter(function (f) { return cur[f.name]; }).map(function (f) { return f.name; });
    if (on.length === FEEDS.length) return "*";
    if (on.length === 1) return on[0];
    return "multi";
  }

  function syncFilters() {
    elCatLabel.textContent = catTitle(state.category);
    var key = currentSourceKey();
    elSrcLabel.textContent =
      key === "*" ? "Все источники" :
      key === "multi" ? "Несколько источников" : key;
    var day = DAY_OPTIONS.filter(function (o) { return o.key === state.day; })[0] || DAY_OPTIONS[0];
    elDayLabel.textContent = dayOptionText(day.key);
    renderMenus();
  }

  function renderMenus() {
    elCatMenu.innerHTML = CATEGORIES.map(function (cat) {
      return '<button type="button" class="dd-opt' + (cat.id === state.category ? " active" : "") +
        '" data-cat="' + cat.id + '" role="option">' + esc(cat.title) + CHECK_SVG + '</button>';
    }).join("");
    var key = currentSourceKey();
    var rows = [{ key: "*", text: "Все источники" }].concat(
      FEEDS.map(function (f) { return { key: f.name, text: f.name }; })
    );
    elSrcMenu.innerHTML = rows.map(function (r) {
      return '<button type="button" class="dd-opt' + (r.key === key ? " active" : "") +
        '" data-src="' + esc(r.key) + '" role="option">' + esc(r.text) + CHECK_SVG + '</button>';
    }).join("");
    elDayMenu.innerHTML = DAY_OPTIONS.map(function (o) {
      return '<button type="button" class="dd-opt' + (o.key === state.day ? " active" : "") +
        '" data-day="' + o.key + '" role="option">' + esc(dayOptionText(o.key)) + CHECK_SVG + '</button>';
    }).join("");
  }

  function selectDay(key) {
    var ok = DAY_OPTIONS.some(function (o) { return o.key === key; });
    state.day = ok ? key : "today";
    storageSet(STORAGE_DAY, state.day);
    syncFilters();
    render();
  }

  function initFilters() {
    renderMenus();

    elCatBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      toggleMenu(ddCat, elCatMenu, elCatBtn);
    });
    elSrcBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      toggleMenu(ddSrc, elSrcMenu, elSrcBtn);
    });
    elDayBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      toggleMenu(ddDay, elDayMenu, elDayBtn);
    });

    elCatMenu.addEventListener("click", function (e) {
      var opt = e.target.closest(".dd-opt");
      if (!opt) return;
      closeMenus();
      selectCategory(opt.getAttribute("data-cat"));
    });

    elSrcMenu.addEventListener("click", function (e) {
      var opt = e.target.closest(".dd-opt");
      if (!opt) return;
      closeMenus();
      var v = opt.getAttribute("data-src");
      var cur = {};
      FEEDS.forEach(function (f) { cur[f.name] = (v === "*" ? true : f.name === v); });
      saveSources(cur);
      if (v === "*") setStatus("Показаны все источники");
    });

    elDayMenu.addEventListener("click", function (e) {
      var opt = e.target.closest(".dd-opt");
      if (!opt) return;
      closeMenus();
      selectDay(opt.getAttribute("data-day"));
    });

    // Клик мимо меню закрывает его
    document.addEventListener("click", function (e) {
      if (!e.target.closest(".dd")) closeMenus();
    });
  }

  // ── Тема ──────────────────────────────────────────────────────────────
  function applyTheme(t) {
    document.documentElement.setAttribute("data-theme", t);
    // Тема хранится без JSON — её читает сырым значением inline-скрипт в <head>
    try { localStorage.setItem(STORAGE_THEME, t); } catch (e) { /* нет localStorage */ }
  }

  btnTheme.addEventListener("click", function () {
    var cur = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    applyTheme(cur === "dark" ? "light" : "dark");
  });

  btnRefresh.addEventListener("click", fetchAll);

  // ── Старт ─────────────────────────────────────────────────────────────
  var savedDay = storageGet(STORAGE_DAY, "today");
  state.day = DAY_OPTIONS.some(function (o) { return o.key === savedDay; }) ? savedDay : "today";
  elCompactToggle.checked = compactMode();
  initFilters();
  selectCategory("main");
  syncFilters();
  startAuto();
  var hadCache = loadCache();
  if (hadCache) {
    render();
    setStatus("Обновлено " + relTime(state.fetchedAt || 0));
  }

  var stale = !hadCache || !state.fetchedAt || (Date.now() - state.fetchedAt) > STALE_MS;
  if (stale) {
    fetchAll();
  } else {
    setStatus("Обновлено в " + new Date(state.fetchedAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }));
  }

  // PWA: service worker — только по https (GitHub Pages); на http (localhost) не нужен.
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("./sw.js");
  }
})();
