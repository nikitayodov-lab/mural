// Порядок обводки: жадный алгоритм ближайшего конца. Уменьшает холостые ходы.
import { polylineLength } from './hatch.js';

export const MAX_PATHS = 12000;

/**
 * paths — массив ломаных [[x,y],...] в координатах рисунка (мм).
 * start — точка, из которой начинается первый холостой ход.
 * Возвращает { paths, travelDistance, drawDistance, reversedCount }.
 */
export function orderPaths(paths, start = [0, 0], maxPaths = MAX_PATHS) {
  const items = [];
  for (const raw of paths || []) {
    if (!raw || raw.length < 2) continue;
    const pts = [];
    for (const p of raw) {
      if (!Array.isArray(p) || p.length < 2) continue;
      if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
      const prev = pts[pts.length - 1];
      if (prev && Math.abs(prev[0] - p[0]) < 1e-6 && Math.abs(prev[1] - p[1]) < 1e-6) continue;
      pts.push([p[0], p[1]]);
    }
    if (pts.length < 2) continue;
    const len = polylineLength(pts);
    if (len < 0.02) continue;
    items.push({ pts, len });
  }
  if (items.length > maxPaths) {
    const err = new Error(`Слишком много траекторий: ${items.length}. Увеличьте шаг штриховки или упростите рисунок (лимит ${maxPaths}).`);
    err.code = 'TOO_MANY_PATHS';
    throw err;
  }

  const used = new Uint8Array(items.length);
  const ordered = [];
  let travel = 0;
  let draw = 0;
  let reversed = 0;
  let cx = start[0];
  let cy = start[1];

  for (let step = 0; step < items.length; step += 1) {
    let best = -1;
    let bestD = Infinity;
    let bestRev = false;
    for (let i = 0; i < items.length; i += 1) {
      if (used[i]) continue;
      const pts = items[i].pts;
      const a = pts[0];
      const b = pts[pts.length - 1];
      const da = (a[0] - cx) ** 2 + (a[1] - cy) ** 2;
      const db = (b[0] - cx) ** 2 + (b[1] - cy) ** 2;
      if (da < bestD) { bestD = da; best = i; bestRev = false; }
      if (db < bestD) { bestD = db; best = i; bestRev = true; }
    }
    if (best < 0) break;
    used[best] = 1;
    const pts = bestRev ? items[best].pts.slice().reverse() : items[best].pts;
    if (bestRev) reversed += 1;
    travel += Math.sqrt(bestD);
    draw += items[best].len;
    ordered.push(pts);
    const last = pts[pts.length - 1];
    cx = last[0];
    cy = last[1];
  }

  return { paths: ordered, travelDistance: travel, drawDistance: draw, reversedCount: reversed };
}

/** Оценка времени (секунды) по упорядоченным траекториям. */
export function estimatePlan(ordered, motion, startPoint = [0, 0], parkPoint = [0, 0]) {
  let draw = 0;
  let travel = 0;
  let cx = startPoint[0];
  let cy = startPoint[1];
  for (const pts of ordered) {
    const first = pts[0];
    travel += Math.hypot(first[0] - cx, first[1] - cy);
    draw += polylineLength(pts);
    const last = pts[pts.length - 1];
    cx = last[0];
    cy = last[1];
  }
  travel += Math.hypot(parkPoint[0] - cx, parkPoint[1] - cy);
  const seconds = draw / motion.drawSpeed + travel / motion.travelSpeed
    + ordered.length * (motion.penDownDwell + motion.penUpDwell);
  return { drawDistance: draw, travelDistance: travel, seconds };
}
