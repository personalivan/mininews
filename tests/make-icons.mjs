// Генерация PNG-иконок «МиниСводки» без внешних зависимостей (встроенный zlib Node).
// Рисуем программно: градиентный синий фон, белый «лист», цветные строки-заголовки.
// Запуск: node tests/make-icons.mjs
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "icons");
fs.mkdirSync(outDir, { recursive: true });

// ── Минимальный PNG-энкодер (truecolor + alpha, фильтр 0) ────────────────
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function writePng(file, width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
  fs.writeFileSync(file, png);
  console.log("OK", path.relative(root, file), width + "x" + height);
}

// ── Растеризация (суперсэмплинг x2 для сглаживания) ─────────────────────
const SS = 2;

function hex(c) {
  return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
}

const BLUE_TOP = hex("#1a73e8");
const BLUE_BOTTOM = hex("#0b3d91");
const WHITE = [255, 255, 255];
const BAR_ACCENT = hex("#1a73e8");
const BAR_GRAY = hex("#c7cdd6");

function inRoundRect(px, py, x0, y0, x1, y1, r) {
  if (px < x0 || px > x1 || py < y0 || py > y1) return false;
  const cx = Math.max(x0 + r - px, px - (x1 - r), 0);
  const cy = Math.max(y0 + r - py, py - (y1 - r), 0);
  return cx * cx + cy * cy <= r * r;
}

function lerp(a, b, t) { return Math.round(a + (b - a) * t); }

// size — итоговый размер; fullBleed — без скругления фона (maskable/apple);
// contentScale — масштаб «листа» относительно центра (для maskable 0.8).
function drawIcon(size, fullBleed, contentScale) {
  const W = size * SS, H = size * SS;
  const px = new Uint8Array(W * H * 4);
  const S = W; // рисуем в supersampled-координатах
  const cs = contentScale; // безразмерный множитель, координаты уже в supersampled-пространстве
  const radius = fullBleed ? 0 : 0.2 * S;

  // Параметры «листа»
  const pw = 0.62 * S * cs, ph = 0.66 * S * cs;
  const px0 = (S - pw) / 2, px1 = (S + pw) / 2;
  const py0 = (S - ph) / 2, py1 = (S + ph) / 2;
  const pr = 0.06 * S * cs;
  const margin = 0.115 * S * cs; // отступ строк от края листа
  const barH = 0.055 * S * cs, barR = barH / 2;
  const bx0 = px0 + margin, bx1 = px1 - margin;
  const bars = [
    { y: py0 + margin, w: 1.0, color: BAR_ACCENT },
    { y: py0 + margin + (barH + margin * 0.7), w: 0.66, color: BAR_GRAY },
    { y: py0 + margin + 2 * (barH + margin * 0.7), w: 1.0, color: BAR_GRAY },
    { y: py0 + margin + 3 * (barH + margin * 0.7), w: 0.42, color: BAR_GRAY }
  ];

  for (let y = 0; y < H; y++) {
    // Вертикальный градиент фона
    const t = y / H;
    const bg = [lerp(BLUE_TOP[0], BLUE_BOTTOM[0], t), lerp(BLUE_TOP[1], BLUE_BOTTOM[1], t), lerp(BLUE_TOP[2], BLUE_BOTTOM[2], t)];
    for (let x = 0; x < W; x++) {
      let r, g, b, a = 255;
      const bgHit = fullBleed || inRoundRect(x, y, 0, 0, S, S, radius);
      if (!bgHit) { a = 0; r = g = b = 0; }
      else {
        if (inRoundRect(x, y, px0, py0, px1, py1, pr)) {
          // Внутри листа — ищем строку-заголовок
          let bar = null;
          for (const b2 of bars) {
            if (y >= b2.y && y <= b2.y + barH && x >= bx0 && x <= bx0 + (bx1 - bx0) * b2.w) { bar = b2; break; }
          }
          const c = bar ? bar.color : WHITE;
          r = c[0]; g = c[1]; b = c[2];
        } else {
          r = bg[0]; g = bg[1]; b = bg[2];
        }
      }
      const i = (y * W + x) * 4;
      px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
    }
  }

  // Даунсэмплинг SSxSS -> 1x
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const i = ((y * SS + dy) * W + (x * SS + dx)) * 4;
          r += px[i] * px[i + 3]; g += px[i + 1] * px[i + 3]; b += px[i + 2] * px[i + 3];
          a += px[i + 3];
        }
      }
      const n = SS * SS;
      const o = (y * size + x) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round(a / n);
    }
  }
  return out;
}

// Обычные иконки: скруглённый фон с прозрачными углами
writePng(path.join(outDir, "icon-192.png"), 192, 192, drawIcon(192, false, 1));
writePng(path.join(outDir, "icon-512.png"), 512, 512, drawIcon(512, false, 1));
// Maskable: фон на весь квадрат, содержимое в безопасной зоне (~80%)
writePng(path.join(outDir, "icon-maskable-512.png"), 512, 512, drawIcon(512, true, 0.8));
// Apple touch: непрозрачный квадрат, iOS сам скругляет
writePng(path.join(outDir, "apple-touch-icon.png"), 180, 180, drawIcon(180, true, 1));
console.log("Готово: icons/");
