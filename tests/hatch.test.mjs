import test from 'node:test';
import assert from 'node:assert/strict';
import {
  polylineLength, simplifyPolyline, simplifyClosed, hatchPolygons,
  traceMaskContours, otsuThreshold, despeckleMask, hatchRings,
} from '../app/js/hatch.js';

const close = (a, b, eps) => assert.ok(Math.abs(a - b) <= eps, `expected ${b} ± ${eps}, got ${a}`);

test('длина ломаной и упрощение', () => {
  close(polylineLength([[0, 0], [3, 4]]), 5, 1e-12);
  close(polylineLength([[0, 0], [3, 0], [3, 4]], true), 12, 1e-12);
  const line = [[0, 0], [1, 0.01], [2, -0.01], [3, 0], [4, 0.02]];
  assert.deepEqual(simplifyPolyline(line, 0.1), [[0, 0], [4, 0.02]]);
  assert.deepEqual(simplifyPolyline(line, 0), line);
  const zig = [[0, 0], [1, 1], [2, 0], [3, 1], [4, 0]];
  assert.equal(simplifyPolyline(zig, 0.01).length, 5);
});

test('штриховка квадрата: параллельные отрезки внутри, шаг соблюдён', () => {
  const square = [[0, 0], [100, 0], [100, 100], [0, 100]];
  const segs = hatchPolygons([square], 10, 0);
  assert.equal(segs.length, 9, 'внутренние линии без самых краёв');
  assert.equal(hatchRings([square], 10, 0).length, 9);
  for (const [x1, y1, x2, y2] of segs) {
    close(y1, y2, 1e-9);
    close(x1, 0, 1e-9);
    close(x2, 100, 1e-9);
    assert.ok(y1 > 0 && y1 < 100);
  }
  const ys = segs.map((s) => s[1]).sort((a, b) => a - b);
  for (let i = 1; i < ys.length; i += 1) close(ys[i] - ys[i - 1], 10, 1e-9);
});

test('штриховка под углом 45° и правило чётности для отверстия', () => {
  const outer = [[0, 0], [40, 0], [40, 40], [0, 40]];
  const hole = [[10, 10], [30, 10], [30, 30], [10, 30]];
  // Внешний и внутренний контуры передаём как один набор колец: чётность вырезает отверстие.
  const segs = hatchRings([outer, hole], 6, 45);
  assert.ok(segs.length >= 6);
  const center = [20, 20];
  for (const [x1, y1, x2, y2] of segs) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const L2 = dx * dx + dy * dy;
    const t = ((center[0] - x1) * dx + (center[1] - y1) * dy) / L2;
    const px = x1 + t * dx;
    const py = y1 + t * dy;
    const outside = Math.abs(px - 20) > 10.5 || Math.abs(py - 20) > 10.5;
    // Отрезок не должен проходить через внутренность отверстия (10..30).
    assert.ok(outside || t < 0 || t > 1, 'штрих не попадает в отверстие');
    for (const [x, y] of [[x1, y1], [x2, y2]]) {
      assert.ok(x >= -1e-9 && x <= 40 + 1e-9 && y >= -1e-9 && y <= 40 + 1e-9);
    }
  }
  assert.throws(() => hatchPolygons([outer], 0), /RangeError/);
});

test('трассировка маски: квадрат и рамка с отверстием', () => {
  const w = 8;
  const h = 8;
  const solid = new Uint8Array(w * h);
  for (let y = 2; y < 6; y += 1) for (let x = 2; x < 6; x += 1) solid[y * w + x] = 1;
  const loops = traceMaskContours(solid, w, h);
  assert.equal(loops.length, 1);
  close(polylineLength(loops[0], true), 16, 1e-9);

  const frame = new Uint8Array(w * h);
  for (let y = 1; y < 7; y += 1) for (let x = 1; x < 7; x += 1) frame[y * w + x] = 1;
  for (let y = 3; y < 5; y += 1) for (let x = 3; x < 5; x += 1) frame[y * w + x] = 0;
  const loops2 = traceMaskContours(frame, w, h);
  assert.equal(loops2.length, 2, 'внешний и внутренний контуры');
  const lens = loops2.map((l) => polylineLength(l, true)).sort((a, b) => a - b);
  close(lens[0], 8, 1e-9);
  close(lens[1], 24, 1e-9);
});

test('удаление мелких компонент и порог Оцу', () => {
  const w = 12;
  const h = 12;
  const mask = new Uint8Array(w * h);
  // большая область 4×4 (16 px)
  for (let y = 2; y < 6; y += 1) for (let x = 2; x < 6; x += 1) mask[y * w + x] = 1;
  // одиночный пиксель
  mask[10 * w + 10] = 1;
  despeckleMask(mask, w, h, 3);
  assert.equal(mask[10 * w + 10], 0);
  assert.equal(mask[2 * w + 2], 1);
  assert.equal(mask.reduce((a, b) => a + b, 0), 16);

  const gray = new Float32Array(100);
  gray.fill(20, 0, 40);
  gray.fill(230, 40, 100);
  const t = otsuThreshold(gray);
  assert.ok(t >= 20 && t < 230);
});
