// Отрисовка стены, ремней, каретки и симуляции рисования на canvas.
import {
  DEFAULT_PARAMS, deriveGeometry, solveInclination, tangentState,
} from './kinematics.js';

/** Собирает таймлайн движения по упорядоченным траекториям результата. */
export function buildTimeline(result, park) {
  const m = result.motion;
  const segments = [];
  let t = 0;
  let cur = [park[0], park[1]];
  const add = (to, draw) => {
    const len = Math.hypot(to[0] - cur[0], to[1] - cur[1]);
    if (len < 1e-6) return;
    const dur = len / (draw ? m.drawSpeed : m.travelSpeed);
    segments.push({ from: [cur[0], cur[1]], to: [to[0], to[1]], t0: t, t1: t + dur, draw });
    t += dur;
    cur = [to[0], to[1]];
  };
  for (const pts of result.paths) {
    add(pts[0], false);
    t += m.penDownDwell;
    for (let i = 1; i < pts.length; i += 1) add(pts[i], true);
    t += m.penUpDwell;
  }
  add(park, false);
  return { segments, total: t, start: [park[0], park[1]] };
}

/** Положение каретки в момент времени t (секунды). */
export function positionAt(timeline, t) {
  if (!timeline || !timeline.segments.length) return { x: timeline?.start?.[0] ?? 0, y: timeline?.start?.[1] ?? 0 };
  const segs = timeline.segments;
  if (t <= segs[0].t0) return { x: segs[0].from[0], y: segs[0].from[1] };
  let lo = 0;
  let hi = segs.length - 1;
  let idx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].t0 <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  const s = segs[idx];
  if (t >= s.t1) return { x: s.to[0], y: s.to[1] };
  const k = (t - s.t0) / (s.t1 - s.t0);
  return { x: s.from[0] + (s.to[0] - s.from[0]) * k, y: s.from[1] + (s.to[1] - s.from[1]) * k };
}

function rr(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

export class WallPreview {
  constructor(canvas, host) {
    this.canvas = canvas;
    this.host = host;
    this.ctx = canvas.getContext('2d');
    this.scene = null;
    this.width = 1;
    this.height = 1;
    this.dpr = 1;
    this.onResize = () => this.resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(this.onResize);
      this.ro.observe(host);
    } else {
      window.addEventListener('resize', this.onResize);
    }
    this.resize();
  }

  setScene(scene) {
    this.scene = scene;
    this.draw();
  }

  resize() {
    const rect = this.host.getBoundingClientRect();
    const w = Math.max(280, rect.width);
    const h = Math.max(260, rect.height);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.draw();
  }

  draw() {
    const ctx = this.ctx;
    const W = this.width;
    const H = this.height;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const sc = this.scene;
    if (!sc || !sc.layout) return;
    const geo = deriveGeometry(sc.params || DEFAULT_PARAMS);
    const D = geo.anchorDistance;
    const layout = sc.layout;
    const result = sc.result;

    // Мировая рамка: крепления сверху, область и запас снизу.
    const bottom = Math.max(layout.y + layout.height, 500) + 190;
    const view = { x0: -0.15 * D, x1: 1.15 * D, y0: -145, y1: bottom };
    const vw = view.x1 - view.x0;
    const vh = view.y1 - view.y0;
    const pad = 14;
    const scale = Math.min((W - 2 * pad) / vw, (H - 2 * pad) / vh);
    const ox = (W - vw * scale) / 2 - view.x0 * scale;
    const oy = (H - vh * scale) / 2 - view.y0 * scale;
    const X = (wx) => ox + wx * scale;
    const Y = (wy) => oy + wy * scale;
    const S = (mm) => mm * scale;

    // Лёгкая «штукатурная» подложка.
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, '#f6f0e7');
    grad.addColorStop(0.55, '#efe7db');
    grad.addColorStop(1, '#e9dfd1');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    // Детерминированная зернистость, чтобы стена не выглядела пластиком.
    let seed = Math.round(D * 13 + layout.width * 7 + layout.height * 3);
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let i = 0; i < 360; i += 1) {
      const px = rnd() * W;
      const py = rnd() * H;
      const r = 0.4 + rnd() * 1.3;
      ctx.fillStyle = rnd() > 0.5 ? 'rgba(120,100,80,0.035)' : 'rgba(255,255,255,0.07)';
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
    }
    // Мягкая тень от верхнего края.
    const topShade = ctx.createLinearGradient(0, 0, 0, 70);
    topShade.addColorStop(0, 'rgba(80,62,45,0.10)');
    topShade.addColorStop(1, 'rgba(80,62,45,0)');
    ctx.fillStyle = topShade;
    ctx.fillRect(0, 0, W, 70);
    ctx.restore();

    const font = '"Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';
    const pill = (text, cx, cy, opts = {}) => {
      ctx.save();
      ctx.font = `${opts.weight || 600} ${opts.size || 12}px ${font}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const tw = ctx.measureText(text).width;
      const pw = tw + 14;
      const ph = (opts.size || 12) + 9;
      ctx.fillStyle = 'rgba(255,252,247,0.92)';
      rr(ctx, cx - pw / 2, cy - ph / 2, pw, ph, 7);
      ctx.fill();
      ctx.strokeStyle = 'rgba(70,55,40,0.14)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = opts.color || '#3a3027';
      ctx.fillText(text, cx, cy + 0.5);
      ctx.restore();
    };

    // Размер между креплениями.
    const dimY = -82;
    ctx.save();
    ctx.strokeStyle = 'rgba(96,78,62,0.55)';
    ctx.fillStyle = 'rgba(96,78,62,0.75)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(X(0), Y(dimY));
    ctx.lineTo(X(D), Y(dimY));
    ctx.stroke();
    for (const ax of [0, D]) {
      ctx.beginPath();
      ctx.moveTo(X(ax), Y(dimY - 8));
      ctx.lineTo(X(ax), Y(-4));
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(X(ax), Y(dimY));
      ctx.lineTo(X(ax) + 5, Y(dimY - 4));
      ctx.lineTo(X(ax) + 5, Y(dimY + 4));
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(X(ax), Y(dimY));
      ctx.lineTo(X(ax) - 5, Y(dimY - 4));
      ctx.lineTo(X(ax) - 5, Y(dimY + 4));
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
    pill(`между креплениями ${Math.round(D)} мм`, X(D / 2), Y(dimY), { size: 12 });

    // Область рисования.
    ctx.save();
    ctx.setLineDash([7, 6]);
    ctx.strokeStyle = 'rgba(92,74,58,0.45)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(X(layout.x), Y(layout.y), S(layout.width), S(layout.height));
    ctx.restore();
    pill(`${Math.round(layout.width)} × ${Math.round(layout.height)} мм`, X(layout.x) + 70 * Math.min(1, scale * 1.3), Y(layout.y) - 17, { size: 11.5, weight: 600 });
    if (layout.y > 40) {
      ctx.save();
      ctx.strokeStyle = 'rgba(96,78,62,0.4)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(X(-28), Y(0));
      ctx.lineTo(X(-28), Y(layout.y));
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(X(-28), Y(0)); ctx.lineTo(X(-33), Y(9)); ctx.lineTo(X(-23), Y(9));
      ctx.moveTo(X(-28), Y(layout.y)); ctx.lineTo(X(-33), Y(layout.y - 9)); ctx.lineTo(X(-23), Y(layout.y - 9));
      ctx.stroke();
      ctx.restore();
      ctx.save();
      ctx.translate(X(-38), Y(layout.y / 2));
      ctx.rotate(-Math.PI / 2);
      ctx.font = `600 11px ${font}`;
      ctx.fillStyle = 'rgba(80,65,50,0.75)';
      ctx.textAlign = 'center';
      ctx.fillText(`отступ ${Math.round(layout.y)} мм`, 0, 0);
      ctx.restore();
    }

    if (result && sc.timeline) {
      const tl = sc.timeline;
      const t = Math.max(0, Math.min(tl.total, sc.simT ?? tl.total));
      const inkColor = '#23201c';
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      const lw = Math.max(1, Math.min(3.4, S(1.5)));
      ctx.lineWidth = lw;

      // Весь рисунок призраком — видно, куда пойдёт каретка.
      if (t < tl.total - 1e-6) {
        ctx.strokeStyle = 'rgba(55,48,40,0.11)';
        ctx.lineWidth = Math.max(1, lw * 0.85);
        ctx.beginPath();
        for (const s of tl.segments) {
          if (!s.draw) continue;
          ctx.moveTo(X(layout.x + s.from[0]), Y(layout.y + s.from[1]));
          ctx.lineTo(X(layout.x + s.to[0]), Y(layout.y + s.to[1]));
        }
        ctx.stroke();
      }

      // Уже нарисованное.
      ctx.strokeStyle = inkColor;
      ctx.lineWidth = lw;
      ctx.beginPath();
      for (const s of tl.segments) {
        if (!s.draw || s.t0 >= t) continue;
        const k = Math.min(1, (t - s.t0) / (s.t1 - s.t0));
        ctx.moveTo(X(layout.x + s.from[0]), Y(layout.y + s.from[1]));
        ctx.lineTo(X(layout.x + s.from[0] + (s.to[0] - s.from[0]) * k), Y(layout.y + s.from[1] + (s.to[1] - s.from[1]) * k));
      }
      ctx.stroke();
      ctx.restore();

      // Каретка и ремни в текущей точке.
      const pos = positionAt(tl, t);
      const frameX = layout.x + pos.x;
      const frameY = layout.y + pos.y;
      try {
        const gamma = solveInclination(frameX, frameY, geo, 0);
        const st = tangentState(gamma, frameX, frameY, geo);
        if (st) {
          // Ремни от креплений к точкам касания шкивов.
          ctx.save();
          ctx.lineCap = 'round';
          ctx.strokeStyle = 'rgba(74,60,48,0.88)';
          ctx.lineWidth = Math.max(1.4, Math.min(4.2, S(3.2)));
          ctx.beginPath();
          ctx.moveTo(X(0), Y(0));
          ctx.lineTo(X(st.leftX), Y(st.leftY));
          ctx.moveTo(X(D), Y(0));
          ctx.lineTo(X(st.rightX), Y(st.rightY));
          ctx.stroke();
          ctx.strokeStyle = 'rgba(255,255,255,0.25)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(X(0), Y(0));
          ctx.lineTo(X(st.leftX), Y(st.leftY));
          ctx.moveTo(X(D), Y(0));
          ctx.lineTo(X(st.rightX), Y(st.rightY));
          ctx.stroke();
          ctx.restore();

          // Корпус каретки: локальные координаты, начало — точка Q.
          const qx = frameX + geo.dp * Math.sin(gamma);
          const qy = frameY - geo.dp * Math.cos(gamma);
          const bw = 156;
          const bh = 116;
          ctx.save();
          ctx.translate(X(qx), Y(qy));
          ctx.rotate(gamma);
          const bs = S(1);
          // тень
          ctx.save();
          ctx.shadowColor = 'rgba(50,35,20,0.25)';
          ctx.shadowBlur = 14;
          ctx.shadowOffsetY = 6 * Math.max(0.5, bs);
          ctx.fillStyle = 'rgba(250,246,238,0.96)';
          rr(ctx, -bw / 2 * bs, -24 * bs, bw * bs, bh * bs, 16 * Math.max(0.5, bs));
          ctx.fill();
          ctx.restore();
          ctx.strokeStyle = '#2e2924';
          ctx.lineWidth = Math.max(1.2, 2 * Math.min(1, bs + 0.2));
          rr(ctx, -bw / 2 * bs, -24 * bs, bw * bs, bh * bs, 16 * Math.max(0.5, bs));
          ctx.stroke();
          // Моторы
          for (const mx of [-geo.halfSpan, geo.halfSpan]) {
            ctx.beginPath();
            ctx.arc(mx * bs, 0, 21.5 * bs, 0, Math.PI * 2);
            ctx.fillStyle = '#34383d';
            ctx.fill();
            ctx.lineWidth = Math.max(1, 1.2);
            ctx.strokeStyle = '#1f2225';
            ctx.stroke();
            ctx.beginPath();
            ctx.arc(mx * bs, 0, 11 * bs, 0, Math.PI * 2);
            ctx.fillStyle = '#565d66';
            ctx.fill();
            ctx.beginPath();
            ctx.arc(mx * bs, 0, 5.5 * bs, 0, Math.PI * 2);
            ctx.fillStyle = '#e3a35f';
            ctx.fill();
            ctx.strokeStyle = '#8b5a2a';
            ctx.stroke();
          }
          // Маркер в центре, чуть ниже линии моторов.
          ctx.beginPath();
          ctx.arc(0, geo.dp * bs, 7.5 * bs, 0, Math.PI * 2);
          ctx.fillStyle = '#f6efe4';
          ctx.fill();
          ctx.strokeStyle = '#2e2924';
          ctx.lineWidth = Math.max(1, 1.3);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(0, geo.dp * bs, 3.2 * bs, 0, Math.PI * 2);
          ctx.fillStyle = '#c8553d';
          ctx.fill();
          ctx.restore();
        }
      } catch {
        // Если каретка в этот момент вне зоны равновесия, просто не рисуем её.
      }
    }

    // Крепления на стене.
    for (const ax of [0, D]) {
      const cx = X(ax);
      const cy = Y(0);
      const r = Math.max(7, Math.min(11, S(11)));
      ctx.save();
      ctx.shadowColor = 'rgba(40,30,20,0.28)';
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 3;
      ctx.beginPath();
      ctx.arc(cx, cy + 2, r + 2.5, 0, Math.PI * 2);
      ctx.fillStyle = '#fcf8f1';
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = '#c8553d';
      ctx.fill();
      ctx.strokeStyle = '#8f3726';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx - r * 0.25, cy - r * 0.25, r * 0.3, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy, r * 0.28, 0, Math.PI * 2);
      ctx.fillStyle = '#3c2a20';
      ctx.fill();
      ctx.font = `700 11px ${font}`;
      ctx.fillStyle = 'rgba(72,56,42,0.82)';
      ctx.textAlign = 'center';
      ctx.fillText(ax === 0 ? 'Л' : 'П', cx, cy - r - 9);
    }

    // Координатная подпись внизу.
    ctx.save();
    ctx.font = `500 11px ${font}`;
    ctx.fillStyle = 'rgba(88,72,56,0.6)';
    ctx.textAlign = 'left';
    ctx.fillText('вид на стену · размеры в миллиметрах', 14, H - 12);
    ctx.restore();
  }
}
