import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PARAMS, DEG, deriveGeometry, tangentState, solveInclination,
  beltLengthsFromFrame, validateLayout, inspectReach,
} from '../app/js/kinematics.js';

const ORIGINAL = { ...DEFAULT_PARAMS, beltStandoff: 41 };
const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${b} ± ${eps}, got ${a}`);

function inverseFromBelts(targetLeft, targetRight, guess, geo) {
  let x = guess[0];
  let y = guess[1];
  let gammaHint = 0;
  for (let iter = 0; iter < 25; iter += 1) {
    const f = beltLengthsFromFrame(x, y, geo, gammaHint);
    gammaHint = f.gamma;
    const f1 = f.left - targetLeft;
    const f2 = f.right - targetRight;
    if (Math.hypot(f1, f2) < 1e-8) return { x, y, gamma: f.gamma };
    const eps = 0.02;
    const dx = beltLengthsFromFrame(x + eps, y, geo, gammaHint);
    const dy = beltLengthsFromFrame(x, y + eps, geo, gammaHint);
    const j11 = (dx.left - f.left) / eps;
    const j21 = (dx.right - f.right) / eps;
    const j12 = (dy.left - f.left) / eps;
    const j22 = (dy.right - f.right) / eps;
    const det = j11 * j22 - j12 * j21;
    if (Math.abs(det) < 1e-9) throw new Error('singular Jacobian');
    const sx = (f1 * j22 - f2 * j12) / det;
    const sy = (j11 * f2 - j21 * f1) / det;
    x -= sx;
    y -= sy;
  }
  throw new Error('inverse did not converge');
}

test('производная геометрия: точки касания, плечи и шаги на мм', () => {
  const geo = deriveGeometry(DEFAULT_PARAMS);
  close(geo.q, 10.14926 / (2 * Math.SQRT2), 1e-12);
  close(geo.tangentSpan, 89.5 - 2 * geo.q, 1e-12);
  close(geo.dp, geo.q, 1e-12);
  close(geo.dm, 10 + geo.q, 1e-12);
  close(geo.stepsPerMm, 1600 / (Math.PI * 10.14926), 1e-12);
  close(geo.beltTravelPerRev, Math.PI * 10.14926, 1e-12);
  close(geo.weight, 0.55 * 9.81, 1e-12);
  assert.ok(geo.stepsPerMm > 50 && geo.stepsPerMm < 50.5);
});

test('в центре каретка не наклонена, длины ремней равны', () => {
  const geo = deriveGeometry();
  const r = beltLengthsFromFrame(500, 700, geo);
  close(r.gammaDeg, 0, 1e-9);
  close(r.left, r.right, 1e-9);
  close(r.torqueResidual, 0, 1e-8);
});

test('симметрия: зеркальная точка меняет знак наклона и меняет ремни местами', () => {
  const geo = deriveGeometry();
  for (const [x, y] of [[200, 550], [300, 800], [120, 500], [420, 1200]]) {
    const a = beltLengthsFromFrame(x, y, geo);
    const b = beltLengthsFromFrame(geo.anchorDistance - x, y, geo);
    close(a.gammaDeg, -b.gammaDeg, 1e-7, 'gamma');
    close(a.left, b.right, 1e-7, 'left/right');
    close(a.right, b.left, 1e-7, 'right/left');
    assert.ok(a.left < a.right, 'у левого края левый ремень короче');
  }
});

test('чем ниже маркер, тем длиннее оба ремня; растяжение укорачивает команду', () => {
  const geo = deriveGeometry();
  const a = beltLengthsFromFrame(500, 500, geo);
  const b = beltLengthsFromFrame(500, 900, geo);
  assert.ok(b.left > a.left + 300 && b.right > a.right + 300);
  const stretch = deriveGeometry({ ...DEFAULT_PARAMS, beltElongation: 5e-5 });
  const rigid = deriveGeometry({ ...DEFAULT_PARAMS, beltElongation: 0 });
  const rs = beltLengthsFromFrame(200, 700, stretch);
  const rr = beltLengthsFromFrame(200, 700, rigid);
  close(rr.left, rs.left3d, 1e-12);
  assert.ok(rs.left < rr.left, 'под нагрузкой катушка должна выдать меньше ремня');
  close(rr.left, rs.left * (1 + 5e-5 * rs.forces.left), 1e-9);
});

test('момент равновесия практически равен нулю в широкой выборке точек', () => {
  const geo = deriveGeometry();
  for (const D of [700, 1000, 1500]) {
    const g = deriveGeometry({ ...DEFAULT_PARAMS, anchorDistance: D });
    for (const fx of [0.12, 0.25, 0.4, 0.5, 0.6, 0.75, 0.88]) {
      for (const fy of [0.18, 0.35, 0.6, 0.9]) {
        const x = fx * D;
        const y = fy * D;
        const r = beltLengthsFromFrame(x, y, g);
        assert.ok(Number.isFinite(r.left) && Number.isFinite(r.right));
        assert.ok(Math.abs(r.torqueResidual) < 1e-5, `T=${r.torqueResidual} в (${x}, ${y})`);
        assert.ok(Math.abs(r.gammaDeg) < 65, 'наклон в разумных пределах');
        const st = tangentState(r.gamma, x, y, g);
        assert.ok(st && Math.abs(st.torque) < 1e-5);
      }
    }
  }
});

test('сверка с эталонными значениями модели оригинала (без учёта выноса 41 мм)', () => {
  const golden = [
    [500, 550, 714.5624, 714.5624, 0.0],
    [200, 550, 550.9520, 955.1119, 35.8],
    [800, 550, 955.1119, 550.9520, -35.8],
    [250, 550, 571.0340, 910.5888, 28.2],
    [500, 900, 1007.7002, 1007.7002, 0.0],
    [200, 250, 285.7759, 805.4715, 22.4],
  ];
  for (const [x, y, l, r, g] of golden) {
    const got = beltLengthsFromFrame(x, y, ORIGINAL);
    close(got.left, l, 0.12, `left (${x},${y})`);
    close(got.right, r, 0.12, `right (${x},${y})`);
    close(got.gammaDeg, g, 0.1, `gamma (${x},${y})`);
  }
});

test('вынос ремня увеличивает длину на sqrt(flat² + standoff²)', () => {
  const geo0 = deriveGeometry({ ...DEFAULT_PARAMS, beltStandoff: 1, beltElongation: 0 });
  const geo9 = deriveGeometry({ ...DEFAULT_PARAMS, beltStandoff: 9, beltElongation: 0 });
  const a = beltLengthsFromFrame(300, 700, geo0);
  const b = beltLengthsFromFrame(300, 700, geo9);
  close(b.leftFlat, a.leftFlat, 1e-9);
  close(b.left, Math.hypot(b.leftFlat, 9), 1e-9);
  close(a.left, Math.hypot(a.leftFlat, 1), 1e-9);
  assert.ok(b.left > a.left);
});

test('подсказка угла не влияет на результат', () => {
  const geo = deriveGeometry();
  const pts = [[150, 400], [850, 420], [500, 1600], [310, 760], [670, 310]];
  for (const [x, y] of pts) {
    const a = beltLengthsFromFrame(x, y, geo, 0);
    const b = beltLengthsFromFrame(x, y, geo, 0.7);
    const c = beltLengthsFromFrame(x, y, geo, -0.7);
    close(a.left, b.left, 1e-6);
    close(a.left, c.left, 1e-6);
    close(a.gamma, b.gamma, 1e-7);
    close(a.gamma, c.gamma, 1e-7);
  }
});

test('обратная задача: по длинам ремней восстанавливается положение маркера', () => {
  const geo = deriveGeometry();
  const pts = [[300, 650], [520, 500], [700, 800], [250, 1100]];
  for (const [x, y] of pts) {
    const target = beltLengthsFromFrame(x, y, geo);
    const inv = inverseFromBelts(target.left, target.right, [500, 600], geo);
    close(inv.x, x, 1e-3, `x для (${x},${y})`);
    close(inv.y, y, 1e-3, `y для (${x},${y})`);
    close(inv.gamma, target.gamma, 1e-4, `gamma для (${x},${y})`);
  }
});

test('некорректные точки и параметры отклоняются', () => {
  const geo = deriveGeometry();
  assert.throws(() => beltLengthsFromFrame(0, 500, geo), /OUT_OF_REACH/);
  assert.throws(() => beltLengthsFromFrame(-10, 500, geo), /OUT_OF_REACH/);
  assert.throws(() => beltLengthsFromFrame(1000, 500, geo), /OUT_OF_REACH/);
  assert.throws(() => beltLengthsFromFrame(500, 0, geo), /OUT_OF_REACH/);
  assert.throws(() => beltLengthsFromFrame(500, -5, geo), /OUT_OF_REACH/);
  assert.throws(() => beltLengthsFromFrame(20, 20, geo), /OUT_OF_REACH/);
  assert.throws(() => beltLengthsFromFrame(NaN, 500, geo), /RangeError/);
  assert.throws(() => deriveGeometry({ anchorDistance: 0 }), /RangeError/);
  assert.throws(() => deriveGeometry({ pulleyAxisDistance: 1 }), /RangeError/);
  assert.throws(() => deriveGeometry({ mass: -1 }), /RangeError/);
});

test('проверка области рисунка', () => {
  const ok = validateLayout({ x: 200, y: 250, width: 600, height: 400 });
  assert.equal(ok.ok, true, ok.errors.join('; '));
  assert.equal(ok.errors.length, 0);
  assert.ok(ok.meta.topCenterBelt > 500);

  assert.equal(validateLayout({ x: -1, y: 250, width: 600, height: 400 }).ok, false);
  assert.equal(validateLayout({ x: 500, y: 250, width: 600, height: 400 }).ok, false);
  assert.equal(validateLayout({ x: 200, y: 20, width: 600, height: 400 }).ok, false);
  assert.equal(validateLayout({ x: 200, y: 250, width: 5, height: 400 }).ok, false);
  assert.equal(validateLayout({ x: 1, y: 70, width: 998, height: 100 }).ok, false, 'углы у креплений недостижимы');
});

test('inspectReach возвращает диапазон длин и наклон', () => {
  const r = inspectReach({ x: 200, y: 250, width: 600, height: 400 });
  assert.ok(r.minLeft >= 250 && r.maxLeft <= 1100);
  assert.ok(r.minRight >= 250 && r.maxRight <= 1100);
  assert.ok(r.maxTiltDeg > 10 && r.maxTiltDeg < 65);
});
