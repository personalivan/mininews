// Конфиг источников и категорий «МиниСводки».
// Общие ленты СМИ; категоризация — по тегам <category> источника,
// а для лент без тегов (РБК) — по ключевым словам заголовка/описания.

var FEEDS = [
  { name: "Lenta", url: "https://lenta.ru/rss/news" },
  { name: "ТАСС", url: "https://tass.ru/rss/v2.xml" },
  { name: "РБК", url: "https://rssexport.rbc.ru/rbcnews/news/30/full.rss" },
  { name: "Коммерсантъ", url: "https://www.kommersant.ru/RSS/news.xml" },
  { name: "РИА Новости", url: "https://ria.ru/export/rss2/archive/index.xml" },
  { name: "Ведомости", url: "https://www.vedomosti.ru/rss/news" },
  { name: "Interfax", url: "https://www.interfax.ru/rss.asp" },
  { name: "RT на русском", url: "https://russian.rt.com/rss" }
];

// Новости приходят одним файлом data/news.json — его собирает
// GitHub Actions (tools/build-news.mjs) напрямую из этих же лент.
// Внешние сервисы (rss2json, XML-прокси, Firebase) не используются.

// Категории приложения. match — подстроки (lowercase) для тега <category>
// или, при отсутствии тегов, для заголовка+описания. exclude — стоп-подстроки.
var CATEGORIES = [
  { id: "main",     title: "Главное",    match: null, exclude: null },
  { id: "russia",   title: "Россия",     match: ["росси", "москва", "санкт-петербург", "силовые структуры", "происшестви"],
                    exclude: ["белорусси"] },
  { id: "world",    title: "Мир",        match: ["мир", "бывший ссср", "снг", "украин", "политик", "дипломат", "санкц", "геополит"],
                    exclude: null },
  { id: "business", title: "Бизнес",     match: ["экономик", "бизнес", "финанс", "рынок", "нефть", "деньги", "банк", "инфляц", "рубл", "бирж"],
                    exclude: null },
  { id: "tech",     title: "Технологии", match: ["технолог", "интернет", "hitech", "hi-tech", "it-компани", "цифров", "телефон", "гаджет", "телеком", "искусственный интеллект", "ии ", "криптовалют"],
                    exclude: null },
  { id: "sport",    title: "Спорт",      match: ["спорт", "футбол", "хоккей", "олимпиад", "чемпионат", "теннис", "хокке"],
                    exclude: null },
  { id: "science",  title: "Наука",      match: ["наук", "космос", "физик", "биолог", "медицин", "эколог", "археолог", "исследован"],
                    exclude: null },
  { id: "culture",  title: "Культура",   match: ["культур", "кино", "музык", "театр", "искусств", "книг", "литератур", "фильм"],
                    exclude: null }
];
