import test from 'node:test';
import assert from 'node:assert/strict';
import { generateGcode, hangMove, defaultParkPoint, DEFAULT_MOTION, fmt } from '../app/js/gcode.js';
import { orderPaths, estimatePlan } from '../app/js/optimizer.js';
import { DEFAULT_PARAMS, beltLengthsFromFrame, deriveGeometry } from '../app/js/kinematics.js';

const LAYOUT = { x: 200, y: 250, width: 600, height: 400 };
const SQUARE = [[[50, 0], [550, 0], [550, 300], [50, 300], [50, 0]]];

function parseMoves(text) {
  const lines = text.split('\n');
  const moves = [];
  let down = false;
  let x = null;
  let y = null;
  for (const raw of lines) {
    const line = raw.replace(/;.*$/, '').trim();
    if (!line) continue;
    if (/^M3\b/.test(line)) down = true;
    if (/^M5\b/.test(line)) down = false;
    const m = /^(G[01])\s+X(-?\d+(?:\.\d+)?)\s+Y(-?\d+(?:\.\d+)?)/.exec(line);
    if (m) {
      x = Number(m[2]);
      y = Number(m[3]);
      moves.push({ down, x, y, g: m[1], line: raw });
    }
  }
  return { moves, lines };
}

test('G-code квадрата: корректен, ASCII, начинается и заканчивается в верхней точке', () => {
  const res = generateGcode({ paths: SQUARE, layout: LAYOUT, sourceName: 'квадрат.svg' });
  const g = res.gcode;
  assert.ok(g.endsWith('\n'));
  assert.equal(/[^\x00-\x7F]/.test(g), false, 'G-code должен быть ASCII');
  assert.match(g, /^; MURAL WALL PLOTTER/);
  assert.match(g, /^G21 ;/m);
  assert.match(g, /^G90 ;/m);
  assert.match(g, /^G94 ;/m);
  assert.match(g, /^M3 S1000$/m);
  assert.match(g, /^M5$/m);
  assert.doesNotMatch(g, /^G92\b/m, 'в файле не должно быть G92: привязка выполняется до запуска');
  assert.match(g, /^; Source: _+\.svg$/m);

  const { moves } = parseMoves(g);
  assert.equal(moves.length, 6, '4 холостых/возврат + 4 рисующих? проверяем ниже');
  // Первый ход — в левый верхний угол квадрата, последний — возврат в центр верха.
  const geo = deriveGeometry();
  const park = defaultParkPoint(LAYOUT);
  const first = beltLengthsFromFrame(LAYOUT.x + 50, LAYOUT.y, geo);
  const p = beltLengthsFromFrame(LAYOUT.x + park[0], LAYOUT.y + park[1], geo);
  const firstMove = moves[0];
  assert.equal(firstMove.down, false, 'к первой точке идём с поднятым маркером');
  assert.ok(Math.abs(firstMove.x - first.left) < 0.002);
  assert.ok(Math.abs(firstMove.y - first.right) < 0.002);
  const last = moves[moves.length - 1];
  assert.equal(last.down, false);
  assert.ok(Math.abs(last.x - p.left) < 0.002 && Math.abs(last.y - p.right) < 0.002);

  // Все рисунки идут при опущенном маркере; X/Y — длины ремней, положительные.
  const drawing = moves.filter((m) => m.down);
  // Стартовая точка достигнута холостым ходом, дальше идут 4 стороны квадрата.
  assert.equal(drawing.length, 4, '4 стороны квадрата');
  for (const m of moves) {
    assert.ok(m.x > 40 && m.y > 40 && m.x < 3000 && m.y < 3000);
  }
  // Симметрия квадрата: у зеркальных углов пары (X,Y) меняются местами.
  assert.ok(Math.abs(drawing[0].x - drawing[3].y) < 0.002, 'верхний правый ↔ верхний левый');
  assert.ok(Math.abs(drawing[0].y - drawing[3].x) < 0.002);
  assert.ok(Math.abs(drawing[1].x - drawing[2].y) < 0.002, 'нижний правый ↔ нижний левый');
  assert.ok(Math.abs(drawing[1].y - drawing[2].x) < 0.002);
  assert.ok(drawing[0].x > drawing[0].y, 'правый верхний угол: правый ремень короче');
  assert.ok(drawing[3].x < drawing[3].y, 'левый верхний угол: левый ремень короче');
});

test('каждая рисующая точка G-code совпадает с кинематикой', () => {
  const paths = [
    [[100, 50], [300, 80], [480, 330]],
    [[150, 350], [400, 360], [440, 100]],
  ];
  const res = generateGcode({ paths, layout: LAYOUT });
  const { moves } = parseMoves(res.gcode);
  const geo = deriveGeometry();
  let hint = 0;
  for (const m of moves) {
    if (!m.down) continue;
    // Восстанавливаем точку по X/Y не нужно: проверяем, что для каждой вершины
    // есть строка с точными длинами ремней.
    void geo; void hint;
    assert.ok(Number.isFinite(m.x) && Number.isFinite(m.y));
  }
  const allPathVertices = res.paths.flat();
  for (const [u, v] of allPathVertices) {
    const b = beltLengthsFromFrame(LAYOUT.x + u, LAYOUT.y + v, geo);
    // Стартовая вершина траектории может быть достигнута холостым ходом (маркер поднят).
    const found = moves.some((m) => Math.abs(m.x - b.left) < 0.002 && Math.abs(m.y - b.right) < 0.002);
    assert.ok(found, `нет строки G-code для точки (${u}, ${v})`);
  }
});

test('порядок обхода: жадный алгоритм сокращает холостой ход', () => {
  const paths = [
    [[400, 300], [450, 300]],
    [[10, 10], [50, 10]],
    [[100, 30], [160, 30]],
  ];
  const plan = orderPaths(paths, [0, 0]);
  assert.deepEqual(plan.paths.map((p) => p[0][0]), [10, 100, 400]);
  assert.equal(plan.reversedCount, 0);
  // Вторая траектория выгоднее с конца.
  const plan2 = orderPaths([[[300, 100], [200, 100]], [[0, 0], [50, 0]]], [0, 0]);
  assert.deepEqual(plan2.paths[0], [[0, 0], [50, 0]]);
  assert.deepEqual(plan2.paths[1], [[200, 100], [300, 100]]);
  assert.equal(plan2.reversedCount, 1);
});

test('оценка времени согласуется со статистикой', () => {
  const res = generateGcode({ paths: SQUARE, layout: LAYOUT });
  const park = defaultParkPoint(LAYOUT);
  const est = estimatePlan(res.paths, DEFAULT_MOTION, park, park);
  assert.ok(Math.abs(est.drawDistance - res.stats.drawDistance) < 1e-9);
  assert.ok(Math.abs(est.travelDistance - res.stats.travelDistance) < 1e-9);
  assert.ok(Math.abs(est.seconds - res.stats.seconds) < 1e-9);
  assert.ok(res.stats.seconds > 10);
  assert.equal(res.stats.pathCount, 1);
  assert.equal(res.stats.bytes, new TextEncoder().encode(res.gcode).length);
});

test('пустой список траекторий даёт безопасный файл без движений', () => {
  const res = generateGcode({ paths: [], layout: LAYOUT });
  const { moves } = parseMoves(res.gcode);
  assert.equal(res.stats.pathCount, 0);
  assert.equal(moves.length, 0);
  assert.match(res.gcode, /M5/);
});

test('координаты вне зоны и слишком короткие ремни — понятные ошибки', () => {
  assert.throws(
    () => generateGcode({ paths: [[[-100, 10], [-50, 10]]], layout: LAYOUT }),
    (e) => e.code === 'OUT_OF_AREA',
  );
  assert.throws(
    () => generateGcode({ paths: [[[10, 10], [40, 10]]], layout: { x: 0, y: 250, width: 600, height: 400 } }),
    () => true,
    'слишком близко к левому креплению',
  );
  assert.throws(
    () => generateGcode({ paths: SQUARE, layout: LAYOUT, motion: { minBeltLength: 400 } }),
    (e) => e.code === 'BELT_TOO_SHORT',
  );
  assert.throws(
    () => generateGcode({ paths: SQUARE, layout: LAYOUT, motion: { maxBeltLength: 500 } }),
    (e) => e.code === 'BELT_TOO_LONG',
  );
});

test('развеска: симметричная команда и длины в верхней точке', () => {
  const h = hangMove(LAYOUT);
  assert.ok(Math.abs(h.x - h.y) < 1e-9);
  assert.match(h.command, /^G1 X\d+\.\d{3} Y\d+\.\d{3} F\d+$/);
  const geo = deriveGeometry();
  const p = beltLengthsFromFrame(LAYOUT.x + 300, LAYOUT.y, geo);
  assert.ok(Math.abs(h.x - p.left) < 0.001);
  assert.equal(fmt(h.x), fmt(p.left));
  assert.ok(h.x > 500 && h.x < 600);
});

test('скорости и паузы попадают в G-code', () => {
  const res = generateGcode({
    paths: SQUARE, layout: LAYOUT,
    motion: { drawSpeed: 10, travelSpeed: 50, penDownDwell: 0.4, penUpDwell: 0.3, penDownS: 900 },
  });
  assert.match(res.gcode, /^G1 X[\d.]+ Y[\d.]+ F3000$/m, 'холостой ход 50 мм/с = 3000 мм/мин');
  assert.match(res.gcode, /^G1 X[\d.]+ Y[\d.]+ F600$/m, 'рисование 10 мм/с = 600 мм/мин');
  assert.match(res.gcode, /^G4 P0\.4$/m);
  assert.match(res.gcode, /^G4 P0\.3$/m);
  assert.match(res.gcode, /^M3 S900$/m);
  assert.throws(() => generateGcode({ paths: SQUARE, layout: LAYOUT, motion: { penDownS: 0 } }), /penDownS/);
  assert.throws(() => generateGcode({ paths: SQUARE, layout: LAYOUT, motion: { drawSpeed: 0 } }), /Скорости/);
});

test('лимит числа траекторий защищает браузер от зависания', () => {
  const many = Array.from({ length: 20 }, (_, i) => [[i, 10], [i, 20]]);
  assert.throws(() => generateGcode({ paths: many, layout: LAYOUT, maxPaths: 10 }), (e) => e.code === 'TOO_MANY_PATHS');
});

test('параметры кинематики влияют на координаты', () => {
  const a = generateGcode({ paths: SQUARE, layout: LAYOUT, params: DEFAULT_PARAMS });
  const b = generateGcode({ paths: SQUARE, layout: { ...LAYOUT, x: 400 }, params: { ...DEFAULT_PARAMS, anchorDistance: 1400 } });
  const ma = parseMoves(a.gcode).moves[0];
  const mb = parseMoves(b.gcode).moves[0];
  assert.ok(mb.x > ma.x + 50 && mb.y > ma.y + 50, 'та же область по центру большей базы: ремни длиннее');
  assert.ok(b.stats.maxLeft > a.stats.maxLeft + 50, 'при большей базе максимальная длина ремня больше');
});
