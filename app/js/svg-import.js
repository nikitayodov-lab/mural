// Импорт SVG: векторные осевые линии и штриховка заливок.
// Сложные SVG (текст, картинки, clipPath, фильтры) автоматически уходят в растровый конвейер.
import { hatchRings, simplifyPolyline, simplifyClosed } from './hatch.js';
import { computeFit } from './raster.js';
import { MAX_PATHS } from './optimizer.js';

const SHAPE_SELECTOR = 'path, rect, circle, ellipse, line, polyline, polygon';

/** Разбирает строку path на абсолютные подпути. Чистая функция (удобна для тестов). */
export function splitPathToSubpaths(d) {
  const tokens = String(d || '').match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [];
  const isCmd = (t) => /^[a-zA-Z]$/.test(t);
  const argsNeeded = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
  const subpaths = [];
  let i = 0;
  let cmd = null;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let current = null;
  const num = (k) => {
    const v = Number(tokens[k]);
    return Number.isFinite(v) ? v : 0;
  };
  while (i < tokens.length) {
    if (isCmd(tokens[i])) {
      cmd = tokens[i];
      i += 1;
      if (cmd === 'Z' || cmd === 'z') {
        if (current) current.parts.push('Z');
        cx = sx; cy = sy;
        cmd = null;
        continue;
      }
    }
    if (!cmd) { i += 1; continue; }
    const upper = cmd.toUpperCase();
    const rel = cmd !== upper;
    const need = argsNeeded[upper];
    if (need === undefined) { i += 1; cmd = null; continue; }
    if (i + need > tokens.length) break;

    if (upper === 'M') {
      // Новый подпуть. Первая пара — абсолютная точка старта, остальные пары — L.
      const x = num(i) + (rel ? cx : 0);
      const y = num(i + 1) + (rel ? cy : 0);
      i += 2;
      cx = x; cy = y; sx = x; sy = y;
      current = { d: `M${x} ${y}`, parts: [] };
      subpaths.push(current);
      // Неявные пары после M идут как L (абсолютные, чтобы не зависеть от контекста).
      while (i + 1 < tokens.length && !isCmd(tokens[i])) {
        const lx = num(i) + (rel ? cx : 0);
        const ly = num(i + 1) + (rel ? cy : 0);
        i += 2;
        cx = lx; cy = ly;
        current.parts.push(`L${lx} ${ly}`);
      }
      cmd = rel ? 'l' : 'L';
      continue;
    }

    if (!current) continue;
    if (upper === 'L' || upper === 'T') {
      // Может быть несколько пар подряд.
      let first = true;
      while (i + 1 < tokens.length && !isCmd(tokens[i]) && (first || upper === 'L' || upper === 'T')) {
        const x = num(i) + (rel ? cx : 0);
        const y = num(i + 1) + (rel ? cy : 0);
        i += 2;
        cx = x; cy = y;
        current.parts.push(upper === 'L' ? `L${x} ${y}` : `T${x} ${y}`);
        first = false;
        if (upper === 'T') break;
      }
      cmd = upper; // дальнейшие неявные повторы
      continue;
    }

    const take = (k) => { const v = Number(tokens[i + k]); return Number.isFinite(v) ? v : 0; };
    if (upper === 'H') {
      while (i < tokens.length && !isCmd(tokens[i])) {
        cx = take(0) + (rel ? cx : 0);
        i += 1;
        current.parts.push(`L${cx} ${cy}`);
      }
      cmd = 'L';
      continue;
    }
    if (upper === 'V') {
      while (i < tokens.length && !isCmd(tokens[i])) {
        cy = take(0) + (rel ? cy : 0);
        i += 1;
        current.parts.push(`L${cx} ${cy}`);
      }
      cmd = 'L';
      continue;
    }
    if (upper === 'C') {
      const x = take(4) + (rel ? cx : 0); const y = take(5) + (rel ? cy : 0);
      current.parts.push(`C${take(0)} ${take(1)} ${take(2)} ${take(3)} ${x} ${y}`);
      cx = x; cy = y; i += 6;
      continue;
    }
    if (upper === 'S' || upper === 'Q') {
      const x = take(2) + (rel ? cx : 0); const y = take(3) + (rel ? cy : 0);
      current.parts.push(`${upper}${take(0)} ${take(1)} ${x} ${y}`);
      cx = x; cy = y; i += 4;
      continue;
    }
    if (upper === 'A') {
      const x = take(5) + (rel ? cx : 0); const y = take(6) + (rel ? cy : 0);
      current.parts.push(`A${take(0)} ${take(1)} ${take(2)} ${take(3)} ${take(4)} ${x} ${y}`);
      cx = x; cy = y; i += 7;
      continue;
    }
    i += need;
    cmd = null;
  }
  return subpaths
    .map((s) => `${s.d}${s.parts.length ? ' ' + s.parts.join(' ') : ''}`)
    .filter((s) => s.length > 1);
}

function parseLength(value, fallback) {
  const n = parseFloat(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function readViewBox(doc) {
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg') throw new Error('Файл не похож на SVG.');
  const vb = root.getAttribute('viewBox');
  if (vb) {
    const n = vb.trim().split(/[\s,]+/).map(Number);
    if (n.length === 4 && n.every(Number.isFinite) && n[2] > 0 && n[3] > 0) {
      return { x: n[0], y: n[1], w: n[2], h: n[3] };
    }
  }
  return { x: 0, y: 0, w: parseLength(root.getAttribute('width'), 1000), h: parseLength(root.getAttribute('height'), 1000) };
}

/** Удаляет активное содержимое и внешние ссылки, возвращает очищенную строку и документ. */
export function sanitizeSvg(svgText) {
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  if (doc.querySelector('parsererror')) throw new Error('Не удалось разобрать SVG: файл повреждён.');
  const root = doc.documentElement;
  if (root.localName !== 'svg') throw new Error('Файл не похож на SVG.');
  root.querySelectorAll('script, foreignObject, iframe, object, embed').forEach((el) => el.remove());
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) el.removeAttribute(attr.name);
      if ((name === 'href' || name === 'xlink:href') && !/^data:|^#/.test(attr.value.trim())) el.removeAttribute(attr.name);
    }
  }
  return { doc, text: new XMLSerializer().serializeToString(doc) };
}

function paintVisible(color, opacity = 1) {
  if (!color) return false;
  const c = String(color).trim().toLowerCase();
  if (c === 'none' || c === 'transparent') return false;
  if (opacity <= 0.01) return false;
  const m = /^rgba?\(([^)]+)\)$/.exec(c);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length >= 4 && parts[3] <= 0.01) return false;
    if (parts.length >= 3) {
      const lum = 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2];
      if (lum >= 248) return false; // белая краска на белой стене не видна
    }
  }
  if (c === '#fff' || c === '#ffffff' || c === 'white') return false;
  return true;
}

// CTM скрытого SVG уже переводит координаты в систему viewBox (с учётом transforms),
// поэтому здесь только масштабируем их в миллиметры области рисунка.
function makeMapper(viewBox, fit) {
  const sx = fit.w / viewBox.w;
  const sy = fit.h / viewBox.h;
  return (x, y) => [fit.x0 + x * sx, fit.y0 + y * sy];
}

function matrixOf(el) {
  try {
    const m = el.getCTM();
    if (!m) return null;
    return [m.a, m.b, m.c, m.d, m.e, m.f];
  } catch {
    return null;
  }
}

function applyMatrix(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function samplePathElement(el, m, viewBox, fit, map, stepMm) {
  const total = el.getTotalLength();
  if (!(total > 0)) return [];
  // Точки длины считаются в пользовательских единицах, а не в миллиметрах.
  const mmPerUser = Math.min(fit.w / viewBox.w, fit.h / viewBox.h) || 1;
  const stepUser = Math.max(0.02, stepMm / mmPerUser);
  const n = Math.max(1, Math.min(12000, Math.ceil(total / stepUser)));
  const pts = [];
  let prev = null;
  let prevV = null;
  for (let i = 0; i <= n; i += 1) {
    const p = el.getPointAtLength((total * i) / n);
    const local = applyMatrix(m, p.x, p.y);
    const v = map(local[0], local[1]);
    if (prevV) {
      // Защита от скачка между подпутями, если браузер всё же вернул его внутри одного path.
      if (Math.hypot(v[0] - prevV[0], v[1] - prevV[1]) > 80) { prev = null; }
    }
    if (!prev || Math.hypot(v[0] - prevV[0], v[1] - prevV[1]) > 1e-9) pts.push(v);
    prev = v;
    prevV = v;
  }
  return pts;
}

/**
 * Векторный импорт SVG. Возвращает {paths, fit, meta} или {needsRaster: true, reason}.
 * target: {width, height, fitMode}; options: {hatchSpacing, hatchAngle, simplify}
 */
export async function importSvgVector(svgText, target, options = {}, onProgress = () => {}) {
  const opts = { hatchSpacing: 8, hatchAngle: -45, simplify: 0.25, ...options };
  const { doc } = sanitizeSvg(svgText);
  const root = doc.documentElement;
  const viewBox = readViewBox(doc);
  const fit = computeFit(viewBox.w, viewBox.h, target.width, target.height, target.fitMode || 'fit');
  const map = makeMapper(viewBox, fit);

  // Быстрый отказ для возможностей, которые браузер не отдаёт как геометрию.
  if (root.querySelector('text, image, use, foreignObject')) return { needsRaster: true, reason: 'В SVG есть текст, картинка или ссылка <use>.' };

  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-100000px;top:0;width:10px;height:10px;overflow:hidden;opacity:0;pointer-events:none;';
  const svg = root.cloneNode(true);
  svg.setAttribute('width', String(viewBox.w));
  svg.setAttribute('height', String(viewBox.h));
  svg.setAttribute('viewBox', `${viewBox.x} ${viewBox.y} ${viewBox.w} ${viewBox.h}`);
  svg.style.maxWidth = 'none';
  host.appendChild(svg);
  document.body.appendChild(host);

  try {
    const shapes = Array.from(svg.querySelectorAll(SHAPE_SELECTOR));
    const raw = [];
    let shapesUsed = 0;

    for (const el of shapes) {
      if (el.closest('defs, clipPath, mask, pattern, symbol, marker')) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      let opacity = Number(style.opacity);
      if (!Number.isFinite(opacity)) opacity = 1;
      if (opacity <= 0.01) continue;
      const fill = style.fill;
      const stroke = style.stroke;
      if (/url\(/i.test(fill) || /url\(/i.test(stroke)) return { needsRaster: true, reason: 'В SVG используется градиент или узор.' };
      const hasEffect = (v) => Boolean(v) && v !== 'none';
      if (hasEffect(el.getAttribute('clip-path')) || hasEffect(style.clipPath) || hasEffect(style.mask) || hasEffect(style.filter) || hasEffect(el.getAttribute('filter'))) {
        return { needsRaster: true, reason: 'в SVG используется обрезка, маска или фильтр' };
      }
      const fillOn = paintVisible(fill, opacity * (Number(style.fillOpacity) || 1));
      const strokeOn = paintVisible(stroke, opacity * (Number(style.strokeOpacity) || 1)) && parseFloat(style.strokeWidth) > 0;
      if (!fillOn && !strokeOn) continue;
      const m = matrixOf(el);
      if (!m) continue;
      shapesUsed += 1;

      // Подпути: для path делим вручную, для остальных фигур это одна фигура.
      const pieces = [];
      if (el.localName === 'path') {
        const subs = splitPathToSubpaths(el.getAttribute('d') || '');
        for (const d of subs) {
          const tmp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          tmp.setAttribute('d', d);
          svg.appendChild(tmp);
          pieces.push(tmp);
        }
      } else {
        pieces.push(el);
      }

      try {
        const strokePolys = [];
        const fillPolys = [];
        for (const piece of pieces) {
          // Для stroke и fill нужны слегка разные шаги дискретизации.
          const ptsStroke = samplePathElement(piece, m, viewBox, fit, map, 0.35);
          const ptsFill = samplePathElement(piece, m, viewBox, fit, map, 0.8);
          if (strokeOn && ptsStroke.length >= 2) {
            const simp = simplifyPolyline(ptsStroke, opts.simplify * 0.6);
            if (simp.length >= 2) strokePolys.push(simp);
          }
          if (fillOn && ptsFill.length >= 3) {
            // Замкнутый контур без дубликата последней точки.
            let fp = ptsFill;
            if (fp.length > 2 && Math.hypot(fp[0][0] - fp[fp.length - 1][0], fp[0][1] - fp[fp.length - 1][1]) < 1e-6) fp = fp.slice(0, -1);
            fillPolys.push(simplifyClosed(fp, opts.simplify));
          }
        }
        if (strokeOn && strokePolys.length) {
          for (const pts of strokePolys) raw.push({ points: pts, kind: 'stroke' });
        }
        if (fillOn && fillPolys.length >= 1) {
          // Даже если контур не замкнут, SVG заливает его по неявному замыканию.
          const segs = hatchRings(fillPolys, opts.hatchSpacing, opts.hatchAngle);
          for (const [x1, y1, x2, y2] of segs) {
            if (Math.hypot(x2 - x1, y2 - y1) >= 0.25) raw.push({ points: [[x1, y1], [x2, y2]], kind: 'hatch' });
          }
        }
      } finally {
        for (const piece of pieces) if (piece !== el) piece.remove();
      }
      if (raw.length > MAX_PATHS) {
        const e = new Error(`Слишком много траекторий (${raw.length}). Увеличьте шаг штриховки или упростите SVG.`);
        e.code = 'TOO_MANY_PATHS';
        throw e;
      }
      onProgress(Math.min(0.95, shapesUsed / Math.max(1, shapes.length) * 0.95));
      if (shapesUsed % 30 === 0) await new Promise((r) => setTimeout(r, 0));
    }

    if (!raw.length) return { needsRaster: true, reason: 'В SVG не найдено видимых фигур с геометрией.' };
    onProgress(1);
    return {
      paths: raw, fit,
      meta: { mode: 'svg-vector', viewBox, shapes: shapesUsed, vectorShapes: shapes.length },
    };
  } finally {
    host.remove();
  }
}

/** Загружает SVG как картинку для растрового запасного пути. */
export async function loadSvgAsImage(svgText) {
  const { doc, text } = sanitizeSvg(svgText);
  const root = doc.documentElement;
  const vb = readViewBox(doc);
  root.setAttribute('width', String(vb.w));
  root.setAttribute('height', String(vb.h));
  if (!root.getAttribute('viewBox')) root.setAttribute('viewBox', `0 0 ${vb.w} ${vb.h}`);
  const blob = new Blob([new XMLSerializer().serializeToString(doc)], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const loaded = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve({ image: img, width: vb.w, height: vb.h });
      img.onerror = () => reject(new Error('Не удалось растрировать SVG.'));
      img.src = url;
    });
    // Если у SVG нет явных размеров, используем viewBox.
    const w = loaded.image.naturalWidth || vb.w;
    const h = loaded.image.naturalHeight || vb.h;
    return { image: loaded.image, width: w, height: h, svgText: text };
  } finally {
    // URL отзываем после загрузки картинки: данные уже в памяти.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
