// Генератор G-code для FluidNC. Оси X и Y — это левый и правый ремни (длины в мм).
// Координаты абсолютные: X = длина левого ремня, Y = длина правого ремня.
import { DEFAULT_PARAMS, beltLengthsFromFrame, deriveGeometry } from './kinematics.js';
import { orderPaths, MAX_PATHS } from './optimizer.js';

export const DEFAULT_MOTION = Object.freeze({
  drawSpeed: 12,          // мм/с, скорость рисования
  travelSpeed: 45,        // мм/с, скорость холостого хода
  penDownDwell: 0.25,     // с, пауза после опускания маркера
  penUpDwell: 0.2,        // с, пауза после подъёма
  penDownS: 1000,         // S для BESC-сервопривода (1000 = max_pulse_us)
  minBeltLength: 32,      // мм, меньше длины парковки (40 мм) с запасом
  maxBeltLength: 5000,    // мм, разумный предел длины ремня
});

function normalizeMotion(motion = {}) {
  const m = { ...DEFAULT_MOTION, ...motion };
  for (const key of ['drawSpeed', 'travelSpeed', 'penDownDwell', 'penUpDwell']) {
    if (!Number.isFinite(m[key]) || m[key] < 0) throw new RangeError(`Некорректная скорость или пауза: ${key}`);
  }
  if (m.drawSpeed <= 0 || m.travelSpeed <= 0) throw new RangeError('Скорости должны быть больше нуля');
  if (!Number.isFinite(m.penDownS) || m.penDownS <= 0 || m.penDownS > 1000) throw new RangeError('penDownS должен быть в диапазоне 1…1000');
  if (!(m.maxBeltLength > m.minBeltLength)) throw new RangeError('maxBeltLength должен быть больше minBeltLength');
  return m;
}

function ascii(text) {
  return String(text ?? 'drawing').replace(/[^\x20-\x7E]/g, '_').replace(/[;()]/g, '_').slice(0, 80);
}

export function fmt(n, digits = 3) {
  if (!Number.isFinite(n)) throw new RangeError('Нечисловое значение координаты');
  const s = n.toFixed(digits);
  return s === '-0.000' ? '0.000' : s;
}

/** Координаты развески: центр верхней кромки области рисунка. */
export function defaultParkPoint(layout) {
  return [layout.width / 2, 0];
}

/** G-code для перевода ремней из парковки в точку развески (выполняется в консоли FluidNC). */
export function hangMove(layout, params = DEFAULT_PARAMS, travelSpeed = 30) {
  const geo = deriveGeometry(params);
  const park = defaultParkPoint(layout);
  const frameX = layout.x + park[0];
  const frameY = layout.y + park[1];
  const b = beltLengthsFromFrame(frameX, frameY, geo, 0);
  return {
    x: b.left,
    y: b.right,
    gammaDeg: b.gammaDeg,
    command: `G1 X${fmt(b.left)} Y${fmt(b.right)} F${Math.round(travelSpeed * 60)}`,
  };
}

/**
 * Главная функция: траектории (в координатах области рисунка, мм) → G-code.
 * layout: {x, y, width, height} — положение области в системе рамы (мм).
 * params — параметры кинематики; motion — скорости и паузы.
 */
export function generateGcode({
  paths,
  layout,
  params = DEFAULT_PARAMS,
  motion = DEFAULT_MOTION,
  sourceName = 'drawing',
  parkPoint = null,
  maxPaths = MAX_PATHS,
}) {
  const geo = deriveGeometry(params);
  const mov = normalizeMotion(motion);
  const park = parkPoint || defaultParkPoint(layout);
  const plan = orderPaths(paths, park, maxPaths);

  const lines = [];
  let beltHint = 0;
  const stats = {
    pathCount: plan.paths.length,
    pointCount: 0,
    drawDistance: plan.drawDistance,
    travelDistance: plan.travelDistance,
    seconds: 0,
    minLeft: Infinity,
    maxLeft: 0,
    minRight: Infinity,
    maxRight: 0,
    maxTiltDeg: 0,
    lines: 0,
    bytes: 0,
  };

  function beltAt(u, v, hint) {
    const areaEps = 1e-6;
    if (!(u >= -areaEps && u <= layout.width + areaEps && v >= -areaEps && v <= layout.height + areaEps)) {
      const e = new Error(`Точка (${u.toFixed(1)}, ${v.toFixed(1)} мм) выходит за область рисунка ${fmt(layout.width, 1)} × ${fmt(layout.height, 1)} мм.`);
      e.code = 'OUT_OF_AREA';
      throw e;
    }
    const frameX = layout.x + u;
    const frameY = layout.y + v;
    let r;
    try {
      r = beltLengthsFromFrame(frameX, frameY, geo, hint);
    } catch {
      const e = new Error(`Точка (${u.toFixed(1)}, ${v.toFixed(1)} мм) вне зоны устойчивого равновесия. Увеличьте отступы или расстояние между креплениями.`);
      e.code = 'OUT_OF_REACH';
      throw e;
    }
    if (r.left < mov.minBeltLength || r.right < mov.minBeltLength) {
      const e = new Error(`В точке (${u.toFixed(1)}, ${v.toFixed(1)} мм) ремень короче допустимого (${fmt(mov.minBeltLength, 1)} мм). Область поднята слишком высоко или близко к креплению.`);
      e.code = 'BELT_TOO_SHORT';
      throw e;
    }
    if (r.left > mov.maxBeltLength || r.right > mov.maxBeltLength) {
      const e = new Error(`В точке (${u.toFixed(1)}, ${v.toFixed(1)} мм) ремень длиннее допустимого (${fmt(mov.maxBeltLength, 0)} мм). Увеличьте максимальную длину или уменьшите область.`);
      e.code = 'BELT_TOO_LONG';
      throw e;
    }
    stats.minLeft = Math.min(stats.minLeft, r.left);
    stats.maxLeft = Math.max(stats.maxLeft, r.left);
    stats.minRight = Math.min(stats.minRight, r.right);
    stats.maxRight = Math.max(stats.maxRight, r.right);
    stats.maxTiltDeg = Math.max(stats.maxTiltDeg, Math.abs(r.gammaDeg));
    return r;
  }

  // Координаты развески проверяем сразу: они попадут в шапку файла.
  const hang = hangMove(layout, geo, mov.travelSpeed);
  const startBelt = beltAt(park[0], park[1], 0);
  beltHint = startBelt.gamma;
  const drawFeed = Math.round(mov.drawSpeed * 60);
  const travelFeed = Math.round(mov.travelSpeed * 60);

  lines.push('; MURAL WALL PLOTTER - generated by the local web app');
  lines.push(`; Source: ${ascii(sourceName)}`);
  lines.push(`; Drawing area: W=${fmt(layout.width, 1)} H=${fmt(layout.height, 1)} mm; anchors: ${fmt(geo.anchorDistance, 1)} mm`);
  lines.push(`; Area origin from left anchor: X=${fmt(layout.x, 1)} Y=${fmt(layout.y, 1)} mm`);
  lines.push(`; Kinematics: pulley_d=${fmt(geo.pulleyDiameter, 4)} mm, standoff=${fmt(geo.beltStandoff, 2)} mm, mass=${fmt(geo.mass, 3)} kg`);
  lines.push('; Axes: X = left belt length [mm], Y = right belt length [mm]. Coordinates are ABSOLUTE.');
  lines.push('; BEFORE RUNNING: home both belts at the parking hooks and zero X/Y to 40 mm as described in docs/CALIBRATION.md.');
  lines.push(`; Hang pose (top center of the area): X=${fmt(hang.x)} Y=${fmt(hang.y)}. After homing run:`);
  lines.push(`;   ${hang.command}`);
  lines.push(`; Paths: ${plan.paths.length}; approx. time: ${(plan.drawDistance / mov.drawSpeed + plan.travelDistance / mov.travelSpeed + plan.paths.length * (mov.penDownDwell + mov.penUpDwell)).toFixed(0)} s`);
  lines.push(';');
  lines.push('G21 ; millimeters');
  lines.push('G90 ; absolute coordinates');
  lines.push('G94 ; feed rate per minute');
  lines.push(`M5 ; pen up (BESC off)`);
  lines.push(`G4 P${mov.penUpDwell}`);

  let cx = park[0];
  let cy = park[1];
  let travelTotal = 0;
  let drawTotal = 0;
  let penIsDown = false;

  for (const pts of plan.paths) {
    const first = pts[0];
    const approach = Math.hypot(first[0] - cx, first[1] - cy);
    if (approach > 0.0005) {
      const b = beltAt(first[0], first[1], beltHint);
      beltHint = b.gamma;
      lines.push(`G1 X${fmt(b.left)} Y${fmt(b.right)} F${travelFeed}`);
      travelTotal += approach;
    }

    if (!penIsDown) {
      lines.push(`M3 S${mov.penDownS}`);
      lines.push(`G4 P${mov.penDownDwell}`);
      penIsDown = true;
    }

    let firstDrawMove = true;
    let px = first[0];
    let py = first[1];
    // Первую точку траектории уже достигли холостым ходом (или она совпала с прошлой).
    if (approach <= 0.0005) {
      const b = beltAt(px, py, beltHint);
      beltHint = b.gamma;
    }
    for (let i = 1; i < pts.length; i += 1) {
      const [u, v] = pts[i];
      const seg = Math.hypot(u - px, v - py);
      if (seg < 0.0005) continue;
      const b = beltAt(u, v, beltHint);
      beltHint = b.gamma;
      if (firstDrawMove) {
        lines.push(`G1 X${fmt(b.left)} Y${fmt(b.right)} F${drawFeed}`);
        firstDrawMove = false;
      } else {
        lines.push(`G1 X${fmt(b.left)} Y${fmt(b.right)}`);
      }
      drawTotal += seg;
      stats.pointCount += 1;
      px = u;
      py = v;
    }
    lines.push('M5');
    lines.push(`G4 P${mov.penUpDwell}`);
    penIsDown = false;
    cx = px;
    cy = py;
  }

  // Возврат в безопасную верхнюю точку (не в парковку: там ремни натянуты до упора).
  const lastBelt = beltAt(park[0], park[1], beltHint);
  beltHint = lastBelt.gamma;
  const back = Math.hypot(park[0] - cx, park[1] - cy);
  if (back > 0.0005) {
    lines.push(`G1 X${fmt(lastBelt.left)} Y${fmt(lastBelt.right)} F${travelFeed}`);
    travelTotal += back;
  }
  lines.push('M5');
  lines.push('; End of job. Motors stay enabled and hold the carriage.');
  lines.push('');

  const text = lines.join('\n');
  stats.drawDistance = drawTotal;
  stats.travelDistance = travelTotal;
  stats.seconds = drawTotal / mov.drawSpeed + travelTotal / mov.travelSpeed
    + plan.paths.length * (mov.penDownDwell + mov.penUpDwell);
  stats.lines = lines.length;
  stats.bytes = new TextEncoder().encode(text).length;
  if (!Number.isFinite(stats.minLeft)) { stats.minLeft = 0; stats.maxLeft = 0; stats.minRight = 0; stats.maxRight = 0; }

  return {
    gcode: text,
    paths: plan.paths,
    stats,
    hang,
    layout,
    motion: mov,
    params: geo,
  };
}

/** Только пересчитать belt-координаты для предпросмотра (без G-code). */
export function beltForDrawingPoint(u, v, layout, params, hint = 0) {
  const geo = deriveGeometry(params);
  return beltLengthsFromFrame(layout.x + u, layout.y + v, geo, hint);
}
