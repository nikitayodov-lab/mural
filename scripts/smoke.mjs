#!/usr/bin/env node
// Быстрая проверка проекта без браузера:
//   npm run smoke
// Поднимает локальный сервер, проверяет раздачу файлов и считает G-code для тестового квадрата.
import assert from 'node:assert/strict';
import { createServer } from '../server.mjs';
import { generateGcode, hangMove, defaultParkPoint } from '../app/js/gcode.js';
import { beltLengthsFromFrame, deriveGeometry } from '../app/js/kinematics.js';

const server = createServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}/`;
const results = [];

async function step(name, fn) {
  try {
    await fn();
    results.push(`OK   ${name}`);
  } catch (err) {
    results.push(`FAIL ${name}: ${err.message}`);
    throw err;
  }
}

try {
  await step('сервер отдаёт index.html', async () => {
    const res = await fetch(base);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    const html = await res.text();
    assert.match(html, /Мурал/);
  });

  await step('JS, CSS и значок доступны', async () => {
    for (const [path, type] of [
      ['js/app.js', /javascript/], ['js/kinematics.js', /javascript/], ['styles.css', /text\/css/], ['favicon.svg', /image\/svg\+xml/],
    ]) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type') || '', type, path);
      assert.ok((await res.arrayBuffer()).byteLength > 100, path);
    }
  });

  await step('примеры SVG и PNG доступны', async () => {
    for (const [path, type, minBytes] of [
      ['samples/demo.svg', /image\/svg\+xml/, 1000],
      ['samples/lineart.svg', /image\/svg\+xml/, 500],
      ['samples/photo.png', /image\/png/, 50000],
    ]) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type') || '', type, path);
      const buf = await res.arrayBuffer();
      assert.ok(buf.byteLength >= minBytes, `${path}: ${buf.byteLength} байт`);
    }
  });

  await step('защита от выхода из папки app', async () => {
    const res = await fetch(base + '%2e%2e/package.json');
    assert.ok(res.status === 400 || res.status === 404, `ожидался 400/404, получен ${res.status}`);
  });

  await step('G-code тестового квадрата 600×400 по кинематике', async () => {
    const layout = { x: 200, y: 250, width: 600, height: 400 };
    const square = [[[50, 0], [550, 0], [550, 300], [50, 300], [50, 0]]];
    const res = generateGcode({ paths: square, layout, sourceName: 'smoke.svg' });
    const g = res.gcode;
    assert.ok(g.length > 500);
    assert.match(g, /^; MURAL WALL PLOTTER/);
    assert.match(g, /^G21 /m);
    assert.match(g, /^G90 /m);
    assert.match(g, /^M3 S1000$/m);
    assert.match(g, /^M5$/m);
    assert.doesNotMatch(g, /[^\x00-\x7F]/, 'G-code должен быть ASCII');
    assert.doesNotMatch(g, /^G92\b/m, 'в G-code не должно быть G92');
    assert.equal(res.stats.pathCount, 1);
    assert.ok(res.stats.drawDistance > 1500 && res.stats.drawDistance < 3500);

    const geo = deriveGeometry();
    const park = defaultParkPoint(layout);
    const p = beltLengthsFromFrame(layout.x + park[0], layout.y + park[1], geo);
    const last = g.trim().split('\n').filter((l) => /^G1 /.test(l)).pop();
    const m = /^G1 X([\d.]+) Y([\d.]+)/.exec(last);
    assert.ok(m, 'последний ход должен быть возвратом в верхнюю точку');
    assert.ok(Math.abs(Number(m[1]) - p.left) < 0.002);
    assert.ok(Math.abs(Number(m[2]) - p.right) < 0.002);
  });

  await step('команда развески симметрична и положительна', async () => {
    const h = hangMove({ x: 200, y: 250, width: 600, height: 400 });
    assert.match(h.command, /^G1 X\d+\.\d{3} Y\d+\.\d{3} F\d+$/);
    assert.ok(h.x > 0 && Math.abs(h.x - h.y) < 1e-9);
  });

  console.log(results.join('\n'));
  console.log(`\nSmoke пройден: ${results.length} проверок.`);
} catch {
  console.error(results.join('\n'));
  process.exitCode = 1;
} finally {
  await new Promise((resolve) => server.close(resolve));
}
