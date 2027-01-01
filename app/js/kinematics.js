// Кинематика настенного плоттера на двух ремнях.
//
// Модель повторяет и уточняет KinematicModel.md оригинала nikivanov/mural v2:
// каретка — твёрдое тело в плоскости стены; два ремня выходят из точек касания
// шкивов и идут к двум креплениям на стене. Каретка немного наклоняется (gamma),
// ремни растягиваются под весом. Модуль не зависит от DOM и работает в Node и браузере.
//
// Система координат рамы: начало в левом креплении, X вправо, Y вниз (мм).
// Система координат рисунка: начало в левом верхнем углу области рисования.

export const DEG = Math.PI / 180;
export const TORQUE_SCAN_STEP = 0.5 * DEG;
export const TORQUE_MAX_GAMMA = 70 * DEG;

/** Параметры по умолчанию для механики из этого репозитория. */
export const DEFAULT_PARAMS = Object.freeze({
  anchorDistance: 1000,       // расстояние между осями креплений на стене, мм
  pulleyDiameter: 10.14926,   // эффективный диаметр шкива вместе с ремнём, мм
  pulleyAxisDistance: 89.5,   // расстояние между осями моторов на каретке, мм
  comOffset: 10,              // центр масс ниже линии осей шкивов, мм
  beltStandoff: 9,            // вынос плоскости ремня от плоскости креплений, мм
  mass: 0.55,                 // масса каретки, кг
  gravity: 9.81,              // м/с²
  beltElongation: 5e-5,       // относительное удлинение ремня, 1/Н
  microsteps: 8,              // микрошаг TMC2209 (DIP: 1/8)
  fullStepsPerRev: 200,       // шагов на оборот NEMA 17 (1.8°)
  homingBeltLength: 40,       // длина ремня от касания шкива до петли на крючке, мм
});

function positive(name, value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name}: нужно положительное число`);
  }
}

/** Производная геометрия: точки касания, плечи, шаги на мм. */
export function deriveGeometry(params = DEFAULT_PARAMS) {
  const p = { ...DEFAULT_PARAMS, ...params };
  positive('anchorDistance', p.anchorDistance);
  positive('pulleyDiameter', p.pulleyDiameter);
  positive('pulleyAxisDistance', p.pulleyAxisDistance);
  positive('beltStandoff', p.beltStandoff);
  positive('mass', p.mass);
  positive('gravity', p.gravity);
  positive('microsteps', p.microsteps);
  positive('fullStepsPerRev', p.fullStepsPerRev);
  if (p.comOffset < 0 || !Number.isFinite(p.comOffset)) throw new RangeError('comOffset: нужно число ≥ 0');
  if (p.beltElongation < 0 || !Number.isFinite(p.beltElongation)) throw new RangeError('beltElongation: нужно число ≥ 0');
  if (p.homingBeltLength <= 0 || !Number.isFinite(p.homingBeltLength)) throw new RangeError('homingBeltLength: нужно число > 0');

  const q = p.pulleyDiameter / (2 * Math.SQRT2);
  const tangentSpan = p.pulleyAxisDistance - 2 * q;
  if (tangentSpan <= 0) throw new RangeError('pulleyAxisDistance слишком мал для выбранного диаметра шкива');
  const dp = q;
  const dm = p.comOffset + q;
  const stepsPerMm = (p.fullStepsPerRev * p.microsteps) / (Math.PI * p.pulleyDiameter);

  return {
    ...p,
    q,
    tangentSpan,
    dp,
    dm,
    halfSpan: tangentSpan / 2,
    weight: p.mass * p.gravity,
    stepsPerMm,
    mmPerStep: 1 / stepsPerMm,
    beltTravelPerRev: Math.PI * p.pulleyDiameter,
  };
}

/**
 * Точки касания ремней и углы ремней при заданном наклоне gamma.
 * penX, penY — координаты маркера в системе рамы (мм).
 */
export function tangentState(gamma, penX, penY, geo) {
  const { halfSpan: s, dp, anchorDistance: D } = geo;
  const c = Math.cos(gamma);
  const sn = Math.sin(gamma);

  const leftX = penX - (s * c - dp * sn);
  const leftY = penY - (s * sn + dp * c);
  const rightX = penX + (s * c + dp * sn);
  const rightY = penY + (s * sn - dp * c);

  const dxL = D - rightX;
  if (!(leftX > 1e-9) || !(leftY > 1e-9) || !(dxL > 1e-9) || !(rightY > 1e-9)) {
    return null;
  }
  const phiL = Math.atan2(leftY, leftX);
  const phiR = Math.atan2(rightY, dxL);
  const sum = phiL + phiR;
  if (!(sum > 1e-9) || sum >= Math.PI - 1e-9) return null;

  const FL = (geo.weight * Math.cos(phiR)) / Math.sin(sum); // натяжение левого ремня, Н
  const FR = (geo.weight * Math.cos(phiL)) / Math.sin(sum); // натяжение правого ремня, Н
  if (!(FL > 0) || !(FR > 0) || !Number.isFinite(FL + FR)) return null;

  // Момент относительно Q. Положительный момент вращает каретку по часовой стрелке
  // на экране; условие равновесия: T_R - T_L + T_m = 0 (см. KinematicModel.md).
  const TL = s * Math.sin(phiL - gamma) * FL;
  const TR = s * Math.sin(phiR + gamma) * FR;
  const Tm = geo.dm * Math.tan(gamma) * geo.weight * Math.cos(gamma);
  const torque = TR - TL + Tm;
  if (!Number.isFinite(torque)) return null;

  return { leftX, leftY, rightX, rightY, phiL, phiR, FL, FR, TL, TR, Tm, torque };
}

/**
 * Ищет равновесный наклон gamma. hint — прошлый угол (рад) для быстрого старта.
 * Возвращает rad или выбрасывает Error('OUT_OF_REACH').
 */
export function solveInclination(penX, penY, geo, hint = 0) {
  const clampHint = (g) => Math.max(-TORQUE_MAX_GAMMA, Math.min(TORQUE_MAX_GAMMA, Number.isFinite(g) ? g : 0));
  let start = clampHint(hint);
  let first = tangentState(start, penX, penY, geo);
  if (!first) {
    start = 0;
    first = tangentState(start, penX, penY, geo);
  }
  if (!first) throw new Error('OUT_OF_REACH');

  const tolT = 1e-9;
  if (Math.abs(first.torque) < tolT) return start;

  function nearestBracket(dir) {
    let a = start;
    let fa = first.torque;
    const steps = Math.ceil((2 * TORQUE_MAX_GAMMA) / TORQUE_SCAN_STEP) + 1;
    for (let i = 1; i <= steps; i += 1) {
      const b = start + dir * i * TORQUE_SCAN_STEP;
      if (Math.abs(b) > TORQUE_MAX_GAMMA + 1e-12) break;
      const sb = tangentState(b, penX, penY, geo);
      if (!sb) {
        a = null;
        continue;
      }
      const fb = sb.torque;
      if (Math.abs(fb) < tolT) return [b, b, fb, fb, i * TORQUE_SCAN_STEP];
      if (a !== null && fa * fb < 0) return [a, b, fa, fb, (i - 0.5) * TORQUE_SCAN_STEP];
      a = b;
      fa = fb;
    }
    return null;
  }

  const plus = nearestBracket(1);
  const minus = nearestBracket(-1);
  let bracket = null;
  if (plus && minus) bracket = plus[4] <= minus[4] ? plus : minus;
  else bracket = plus || minus;
  if (!bracket) throw new Error('OUT_OF_REACH');

  let [a, b, fa, fb] = bracket;
  if (a === b) return a;
  for (let i = 0; i < 45; i += 1) {
    const m = (a + b) / 2;
    const sm = tangentState(m, penX, penY, geo);
    if (!sm) throw new Error('OUT_OF_REACH');
    const fm = sm.torque;
    if (Math.abs(fm) < 1e-12 || Math.abs(b - a) < 1e-11) return m;
    if (fa * fm <= 0) {
      b = m;
      fb = fm;
    } else {
      a = m;
      fa = fm;
    }
  }
  return (a + b) / 2;
}

/**
 * Длины ремней для положения маркера в системе рамы.
 * Возвращает длины в плоскости стены, с учётом выноса и растяжения,
 * и координаты шаговых двигателей (в шагах) для справки.
 */
export function beltLengthsFromFrame(penX, penY, params = DEFAULT_PARAMS, hint = 0) {
  const geo = params.stepsPerMm ? params : deriveGeometry(params);
  const D = geo.anchorDistance;
  if (!Number.isFinite(penX) || !Number.isFinite(penY)) throw new RangeError('Координаты должны быть числами');
  if (!(penX > 0 && penX < D)) throw new Error('OUT_OF_REACH');
  if (!(penY > 0)) throw new Error('OUT_OF_REACH');

  const gamma = solveInclination(penX, penY, geo, hint);
  const state = tangentState(gamma, penX, penY, geo);
  if (!state) throw new Error('OUT_OF_REACH');

  const leftFlat = Math.hypot(state.leftX, state.leftY);
  const rightFlat = Math.hypot(D - state.rightX, state.rightY);
  const left3d = Math.hypot(leftFlat, geo.beltStandoff);
  const right3d = Math.hypot(rightFlat, geo.beltStandoff);

  // Ремень под нагрузкой длиннее; катушка должна выдать меньше, чтобы
  // растянутый ремень оказался нужной длины.
  const left = left3d / (1 + geo.beltElongation * state.FL);
  const right = right3d / (1 + geo.beltElongation * state.FR);

  return {
    left,
    right,
    leftFlat,
    rightFlat,
    left3d,
    right3d,
    leftSteps: left * geo.stepsPerMm,
    rightSteps: right * geo.stepsPerMm,
    gamma,
    gammaDeg: gamma / DEG,
    tiltSide: gamma > 0 ? 'right' : gamma < 0 ? 'left' : 'none',
    forces: { left: state.FL, right: state.FR },
    torqueResidual: state.torque,
    geometry: geo,
  };
}

/** Координата маркера в системе рисунка → система рамы. */
export function drawingToFrame(u, v, layout) {
  return { x: layout.x + u, y: layout.y + v };
}

/** То же, сразу с длинами ремней. */
export function beltLengthsForDrawing(u, v, layout, params = DEFAULT_PARAMS, hint = 0) {
  const f = drawingToFrame(u, v, layout);
  return beltLengthsFromFrame(f.x, f.y, params, hint);
}

/**
 * Проверка области рисования: область должна целиком лежать между креплениями
 * и ниже линии креплений. Возвращает {ok, errors[]}.
 */
export function validateLayout(layout, params = DEFAULT_PARAMS) {
  const geo = params.stepsPerMm ? params : deriveGeometry(params);
  const errors = [];
  const { x, y, width, height } = layout || {};
  for (const [name, value] of [['x', x], ['y', y], ['width', width], ['height', height]]) {
    if (!Number.isFinite(value)) errors.push(`Параметр «${name}» должен быть числом.`);
  }
  if (errors.length) return { ok: false, errors };
  if (width <= 20 || height <= 20) errors.push('Область рисования слишком мала: минимум 20 × 20 мм.');
  if (x < 0) errors.push('Область выходит за левое крепление. Уменьшите ширину или сдвиньте область.');
  if (x + width > geo.anchorDistance) errors.push('Область выходит за правое крепление. Уменьшите ширину или сдвиньте область.');
  if (y <= 0) errors.push('Верх области должен быть ниже линии креплений.');
  const topCenterBelt = Math.hypot(geo.anchorDistance / 2, y);
  if (y < 60) errors.push('Слишком малый верхний отступ: оставьте не меньше 60 мм от линии креплений.');
  if (!errors.length) {
    const probes = [
      [x + 0.5, y + 0.5],
      [x + width - 0.5, y + 0.5],
      [x + 0.5, y + height - 0.5],
      [x + width - 0.5, y + height - 0.5],
      [x + width / 2, y + 0.5],
    ];
    for (const [px, py] of probes) {
      try {
        beltLengthsFromFrame(px, py, geo, 0);
      } catch {
        errors.push('Область задевает крепление или выходит за зону устойчивого равновесия. Уменьшите ширину, увеличьте отступы или расстояние между креплениями.');
        break;
      }
    }
  }
  return { ok: errors.length === 0, errors, meta: { topCenterBelt } };
}

/** Приблизительная максимальная длина ремня для оценки запаса. */
export function inspectReach(layout, params = DEFAULT_PARAMS) {
  const geo = params.stepsPerMm ? params : deriveGeometry(params);
  const pts = [
    [layout.x, layout.y],
    [layout.x + layout.width, layout.y],
    [layout.x, layout.y + layout.height],
    [layout.x + layout.width, layout.y + layout.height],
    [layout.x + layout.width / 2, layout.y],
    [layout.x + layout.width / 2, layout.y + layout.height],
  ];
  let minLeft = Infinity;
  let maxLeft = 0;
  let minRight = Infinity;
  let maxRight = 0;
  let hint = 0;
  for (const [px, py] of pts) {
    const r = beltLengthsFromFrame(px, py, geo, hint);
    hint = r.gamma;
    minLeft = Math.min(minLeft, r.left);
    maxLeft = Math.max(maxLeft, r.left);
    minRight = Math.min(minRight, r.right);
    maxRight = Math.max(maxRight, r.right);
  }
  return {
    minLeft, maxLeft, minRight, maxRight,
    maxTiltDeg: Math.max(...pts.map(([px, py]) => Math.abs(beltLengthsFromFrame(px, py, geo, 0).gammaDeg))),
  };
}
