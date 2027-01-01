// Геометрические помощники: штриховка полигонов, упрощение ломаных,
// трассировка растрового шаблона. Чистые функции, без DOM.

/** Длина ломаной. */
export function polylineLength(points, closed = false) {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  if (closed && points.length > 2) {
    total += Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1]);
  }
  return total;
}

/** Упрощение ломаной алгоритмом Рамера — Дугласа — Пекера. */
export function simplifyPolyline(points, tolerance) {
  if (!(tolerance > 0) || points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  const tol2 = tolerance * tolerance;
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b <= a + 1) continue;
    const [ax, ay] = points[a];
    const [bx, by] = points[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let maxD = -1;
    let maxI = -1;
    for (let i = a + 1; i < b; i += 1) {
      const [px, py] = points[i];
      let d2;
      if (len2 === 0) {
        d2 = (px - ax) ** 2 + (py - ay) ** 2;
      } else {
        const t = ((px - ax) * dx + (py - ay) * dy) / len2;
        const cx = ax + Math.max(0, Math.min(1, t)) * dx;
        const cy = ay + Math.max(0, Math.min(1, t)) * dy;
        d2 = (px - cx) ** 2 + (py - cy) ** 2;
      }
      if (d2 > maxD) { maxD = d2; maxI = i; }
    }
    if (maxD > tol2) {
      keep[maxI] = 1;
      stack.push([a, maxI], [maxI, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Упрощение замкнутого контура: режем в самой дальней от первой точке. */
export function simplifyClosed(points, tolerance) {
  if (points.length < 5) return points.slice();
  let far = 0;
  let farD = -1;
  for (let i = 1; i < points.length; i += 1) {
    const d = (points[i][0] - points[0][0]) ** 2 + (points[i][1] - points[0][1]) ** 2;
    if (d > farD) { farD = d; far = i; }
  }
  const a = simplifyPolyline(points.slice(0, far + 1), tolerance);
  const b = simplifyPolyline(points.slice(far).concat([points[0]]), tolerance);
  const out = a.slice(0, -1).concat(b.slice(0, -1));
  return out.length >= 3 ? out : points.slice();
}

function rotatePoint(x, y, angle) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [x * c + y * s, -x * s + y * c];
}

/**
 * Штриховка набора замкнутых контуров по правилу чётности (even-odd).
 * rings: массив контуров [x,y] в мм. Вложенный контур вырезает отверстие.
 * Линии, попавшие точно на границу фигуры, пропускаются.
 */
export function hatchRings(rings, spacingMm, angleDeg = -45) {
  if (!(spacingMm > 0)) throw new RangeError('Шаг штриховки должен быть больше нуля');
  const angle = (angleDeg * Math.PI) / 180;
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);
  const eps = 1e-9;
  const segments = [];

  const rotRings = [];
  let minV = Infinity;
  let maxV = -Infinity;
  for (const ring of rings || []) {
    if (!ring || ring.length < 3) continue;
    const rot = ring.map(([x, y]) => [x * cosA + y * sinA, -x * sinA + y * cosA]);
    for (const [, v] of rot) {
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    rotRings.push(rot);
  }
  if (!rotRings.length) return segments;

  // Линии с шагом spacing, симметрично относительно середины фигуры.
  const mid = (minV + maxV) / 2;
  const first = Math.ceil((minV - mid) / spacingMm) * spacingMm + mid;
  for (let v = first; v <= maxV + eps; v += spacingMm) {
    if (v <= minV + 1e-7 || v >= maxV - 1e-7) continue;
    const xs = [];
    for (const rot of rotRings) {
      for (let i = 0; i < rot.length; i += 1) {
        const [x1, y1] = rot[i];
        const [x2, y2] = rot[(i + 1) % rot.length];
        if ((y1 <= v && y2 > v) || (y2 <= v && y1 > v)) {
          const t = (v - y1) / (y2 - y1);
          xs.push(x1 + t * (x2 - x1));
        }
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const a = xs[i];
      const b = xs[i + 1];
      if (b - a < 0.05) continue;
      // Обратное преобразование поворота.
      const x1 = a * cosA - v * sinA;
      const y1 = a * sinA + v * cosA;
      const x2 = b * cosA - v * sinA;
      const y2 = b * sinA + v * cosA;
      segments.push([x1, y1, x2, y2]);
    }
  }
  return segments;
}

/** Штриховка каждого контура отдельно (вложенные контуры не вырезают отверстия). */
export function hatchPolygons(polygons, spacingMm, angleDeg = -45) {
  const out = [];
  for (const poly of polygons || []) {
    out.push(...hatchRings([poly], spacingMm, angleDeg));
  }
  return out;
}

/** Замкнутые контуры из бинарной маски (1 = закрашено).
 *  Обход по границам пикселей; координаты — углы пикселей (x..x+1, y..y+1).
 *  Возвращает массив замкнутых ломаных (без повтора первой точки). */
export function traceMaskContours(mask, width, height) {
  const at = (x, y) => (x < 0 || y < 0 || x >= width || y >= height ? 0 : mask[y * width + x]);
  const key = (x, y) => y * (width + 2) + x;
  const loops = [];
  const edges = new Map();
  const addEdge = (ax, ay, bx, by) => {
    const k = key(ax, ay);
    let arr = edges.get(k);
    if (!arr) { arr = []; edges.set(k, arr); }
    arr.push({ ax, ay, bx, by, used: false });
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!mask[y * width + x]) continue;
      if (!at(x, y - 1)) addEdge(x, y, x + 1, y);
      if (!at(x + 1, y)) addEdge(x + 1, y, x + 1, y + 1);
      if (!at(x, y + 1)) addEdge(x + 1, y + 1, x, y + 1);
      if (!at(x - 1, y)) addEdge(x, y + 1, x, y);
    }
  }
  for (const list of edges.values()) {
    for (const edge of list) {
      if (edge.used) continue;
      const loop = [];
      let cur = edge;
      let guard = 0;
      while (cur && !cur.used && guard < width * height * 4 + 16) {
        cur.used = true;
        loop.push([cur.ax, cur.ay]);
        const nexts = edges.get(key(cur.bx, cur.by));
        if (!nexts) { cur = null; break; }
        // Предпочитаем поворот направо, чтобы не склеивать диагональные области.
        let best = null;
        const inDx = cur.bx - cur.ax;
        const inDy = cur.by - cur.ay;
        for (const cand of nexts) {
          if (cand.used) continue;
          if (!best) { best = cand; continue; }
          const dDx = cand.bx - cand.ax;
          const dDy = cand.by - cand.ay;
          const cross = inDx * dDy - inDy * dDx;
          if (cross < 0) best = cand; // в координатах с Y вниз cross < 0 — поворот вправо
        }
        cur = best;
        guard += 1;
      }
      if (loop.length >= 3) loops.push(loop);
    }
  }
  // Убираем дубликаты вершин подряд (не должно быть, но полезно).
  return loops;
}

/** Библиотека Otsu: порог 0..255 по массиву яркости. */
export function otsuThreshold(gray) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i += 1) {
    const v = Math.max(0, Math.min(255, Math.round(gray[i])));
    hist[v] += 1;
  }
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestVar = -1;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) ** 2;
    if (v > bestVar) { bestVar = v; best = t; }
  }
  return best;
}

/** Удаляет связные компоненты меньше minAreaPx из маски (1 = закрашено). */
export function despeckleMask(mask, width, height, minAreaPx) {
  if (!(minAreaPx > 1)) return mask;
  const seen = new Uint8Array(mask.length);
  const stack = new Int32Array(mask.length);
  const comp = new Int32Array(mask.length);
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || seen[start]) continue;
    let sp = 0;
    let n = 0;
    stack[sp++] = start;
    seen[start] = 1;
    while (sp > 0) {
      const p = stack[--sp];
      comp[n++] = p;
      const x = p % width;
      const y = (p - x) / width;
      const push = (q) => { if (mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } };
      if (x > 0) push(p - 1);
      if (x + 1 < width) push(p + 1);
      if (y > 0) push(p - width);
      if (y + 1 < height) push(p + width);
    }
    if (n < minAreaPx) {
      for (let i = 0; i < n; i += 1) mask[comp[i]] = 0;
    }
  }
  return mask;
}
