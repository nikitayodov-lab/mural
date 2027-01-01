import test from 'node:test';
import assert from 'node:assert/strict';
import { splitPathToSubpaths } from '../app/js/svg-import.js';
import { computeFit, thresholdMask, toneHatch, maskToPaths, sampleGray, TONE_LAYERS } from '../app/js/raster.js';

function halfBlackGray(pw, ph, split = 0.5) {
  const gray = new Float32Array(pw * ph);
  for (let y = 0; y < ph; y += 1) {
    for (let x = 0; x < pw; x += 1) gray[y * pw + x] = x < pw * split ? 0 : 255;
  }
  return gray;
}

test('разбор path на подпути: абсолютные и относительные команды', () => {
  assert.deepEqual(splitPathToSubpaths('M0 0 L10 0 M20 0 L30 0'), ['M0 0 L10 0', 'M20 0 L30 0']);
  assert.deepEqual(splitPathToSubpaths('m10 10 10 0 0 10z m20 0 10 0 v10 h-10 z'), [
    'M10 10 L20 10 L20 20 Z',
    'M30 10 L40 10 L40 20 L30 20 Z',
  ]);
  const arc = splitPathToSubpaths('M 5 5 A 10 10 0 0 1 25 5 M 30 30 l 5 5');
  assert.equal(arc.length, 2);
  assert.match(arc[0], /^M5 5 A/);
  assert.equal(arc[1], 'M30 30 L35 35');
  // Кривая Безье и горизонтальные/вертикальные участки.
  assert.deepEqual(splitPathToSubpaths('M0 0 C1 2 3 4 5 6 H10 V20'), ['M0 0 C1 2 3 4 5 6 L10 6 L10 20']);
  assert.deepEqual(splitPathToSubpaths(''), []);
});

test('вписывание изображения в область', () => {
  const fit = computeFit(800, 600, 600, 400, 'fit');
  assert.ok(Math.abs(fit.w - 533.3333) < 1e-3 && fit.h === 400 && Math.abs(fit.x0 - 33.3333) < 1e-3 && fit.y0 === 0);
  assert.deepEqual(computeFit(800, 600, 600, 400, 'stretch'), { x0: 0, y0: 0, w: 600, h: 400 });
  const f = computeFit(100, 100, 300, 150, 'fit');
  assert.equal(f.w, 150);
  assert.equal(f.x0, 75);
  assert.throws(() => computeFit(0, 10, 100, 100), /RangeError/);
});

test('порог и билинейная выборка яркости', () => {
  const gray = new Float32Array([0, 100, 200, 255]);
  assert.deepEqual(Array.from(thresholdMask(gray, 128, false)), [1, 1, 0, 0]);
  assert.deepEqual(Array.from(thresholdMask(gray, 128, true)), [0, 0, 1, 1]);
  assert.equal(sampleGray(new Float32Array([0, 100, 200, 255]), 2, 2, 0.5, 0.5), 138.75);
  assert.equal(sampleGray(new Float32Array([0]), 1, 1, -1, 0), 255);
});

test('тоновая штриховка: тёмная половина покрыта, светлая — нет', () => {
  const pw = 80;
  const ph = 40;
  const gray = halfBlackGray(pw, ph, 0.5);
  const fit = { x0: 0, y0: 0, w: 120, h: 60 };
  const paths = toneHatch(gray, pw, ph, fit, { hatchSpacing: 10, hatchAngle: 0, minRun: 1.2 });
  assert.ok(paths.length > 10);
  const layers = TONE_LAYERS.length;
  for (const [[x1, y1], [x2, y2]] of paths) {
    assert.ok(Math.min(x1, x2) >= -0.01 && Math.max(x1, x2) <= 60.8, 'тёмная половина слева от x=60');
    assert.ok(y1 > 0 && y1 < 60);
    assert.ok(Math.abs(y1 - y2) < 1e-9, 'угол 0° даёт горизонтальные штрихи');
  }
  assert.ok(paths.length > layers * 3);
  assert.throws(() => toneHatch(gray, pw, ph, fit, { hatchSpacing: 0.5 }), /RangeError/);
});

test('тоновая штриховка: инверсия и ограничение числа траекторий', () => {
  const pw = 40;
  const ph = 20;
  const gray = halfBlackGray(pw, ph, 0.5);
  const fit = { x0: 0, y0: 0, w: 80, h: 40 };
  const normal = toneHatch(gray, pw, ph, fit, { hatchSpacing: 10, hatchAngle: 90 });
  const inverted = toneHatch(gray, pw, ph, fit, { hatchSpacing: 10, hatchAngle: 90, invert: true });
  assert.ok(normal.length > 0 && inverted.length > 0);
  const meanX = (paths) => paths.flat().reduce((s, p) => s + p[0], 0) / (paths.length * 2);
  assert.ok(meanX(normal) < 35, `обычная штриховка слева, среднее x=${meanX(normal)}`);
  assert.ok(meanX(inverted) > 45, `инверсия переносит штриховку на правую половину, среднее x=${meanX(inverted)}`);
  assert.throws(
    () => toneHatch(halfBlackGray(80, 80, 1), 80, 80, { x0: 0, y0: 0, w: 120, h: 120 }, { hatchSpacing: 5, hatchAngle: 45, maxPaths: 20 }),
    (e) => e.code === 'TOO_MANY_PATHS',
  );
});

test('маска → контуры и штриховка: квадрат с отверстием', () => {
  const pw = 30;
  const ph = 30;
  const mask = new Uint8Array(pw * ph);
  for (let y = 5; y < 25; y += 1) for (let x = 5; x < 25; x += 1) mask[y * pw + x] = 1;
  for (let y = 12; y < 18; y += 1) for (let x = 12; x < 18; x += 1) mask[y * pw + x] = 0;
  const fit = { x0: 0, y0: 0, w: 60, h: 60 };
  const res = maskToPaths(mask, pw, ph, fit, { hatchSpacing: 5, hatchAngle: 0, simplify: 0.01, outline: true });
  assert.equal(res.contourCount, 2);
  assert.ok(res.hatchCount > 3);
  assert.equal(res.paths.length, res.contourCount + res.hatchCount);
  // Штрихи горизонтальные, шаг 5 мм идут по y = 12.5? (10..50) с отверстием 24..36.
  const hatch = res.paths.slice(2);
  for (const seg of hatch) {
    const [[x1, y1], [x2, y2]] = seg;
    assert.ok(Math.abs(y1 - y2) < 1e-9);
    assert.ok(x1 >= 9.9 && x2 <= 50.1);
  }
  // В районе отверстия нет штрихов, пересекающих его середину.
  for (const [[x1, y1], [x2, y2]] of hatch) {
    if (y1 > 24.1 && y1 < 35.9) assert.ok(x2 <= 24.1 || x1 >= 35.9, `штрих на y=${y1} проходит через отверстие`);
  }
  const noOutline = maskToPaths(mask, pw, ph, fit, { hatchSpacing: 5, hatchAngle: 0, outline: false });
  assert.equal(noOutline.contourCount, 0);
  assert.equal(noOutline.paths.length, noOutline.hatchCount);
});

test('пустая маска не даёт траекторий', () => {
  const res = maskToPaths(new Uint8Array(100), 10, 10, { x0: 0, y0: 0, w: 50, h: 50 }, {});
  assert.equal(res.paths.length, 0);
  assert.equal(res.contourCount, 0);
});
