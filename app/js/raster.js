// Растровый конвейер: изображение → траектории в координатах области рисунка (мм).
// Два стиля:
//   logo — порог → контуры → заливка штриховкой (логотипы, надписи, плотные силуэты);
//   tone — несколько слоёв штриховки с разными порогами (фотографии, полутона).
// Браузерная часть (canvas) отделена от чистых функций, чтобы их можно было тестировать в Node.
import {
  hatchRings, traceMaskContours, simplifyClosed, otsuThreshold, despeckleMask,
} from './hatch.js';
import { MAX_PATHS } from './optimizer.js';

export const TONE_LAYERS = Object.freeze([
  { threshold: 0.16, spacingFactor: 1.0 },
  { threshold: 0.36, spacingFactor: 0.72 },
  { threshold: 0.56, spacingFactor: 0.52 },
  { threshold: 0.76, spacingFactor: 0.38 },
]);

/** Прямоугольник вписывания изображения в область рисунка. */
export function computeFit(srcW, srcH, areaW, areaH, mode = 'fit') {
  if (!(srcW > 0) || !(srcH > 0) || !(areaW > 0) || !(areaH > 0)) throw new RangeError('Размеры должны быть положительными');
  if (mode === 'stretch') return { x0: 0, y0: 0, w: areaW, h: areaH };
  const scale = Math.min(areaW / srcW, areaH / srcH);
  const w = srcW * scale;
  const h = srcH * scale;
  return { x0: (areaW - w) / 2, y0: (areaH - h) / 2, w, h };
}

/** Бинарная маска: 1 — рисуем. По умолчанию тёмные пиксели становятся единицами. */
export function thresholdMask(gray, threshold, invert = false) {
  const mask = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i += 1) {
    const dark = gray[i] <= threshold;
    mask[i] = (invert ? !dark : dark) ? 1 : 0;
  }
  return mask;
}

/** Билинейная выборка яркости 0..255 в пиксельных координатах (центр пикселя = целое). */
export function sampleGray(gray, pw, ph, x, y) {
  if (x < 0 || y < 0 || x > pw - 1 || y > ph - 1) return 255;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(pw - 1, x0 + 1);
  const y1 = Math.min(ph - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const a = gray[y0 * pw + x0];
  const b = gray[y0 * pw + x1];
  const c = gray[y1 * pw + x0];
  const d = gray[y1 * pw + x1];
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
}

/**
 * Тоновая штриховка по массиву яркости (0..255). Чистая функция.
 * Возвращает массив траекторий [[[x1,y1],[x2,y2]], ...] в координатах области рисунка.
 */
export function toneHatch(gray, pw, ph, fit, options = {}, onProgress = null) {
  const spacing = options.hatchSpacing ?? 8;
  const angleDeg = options.hatchAngle ?? -45;
  const invert = Boolean(options.invert);
  const minRun = options.minRun ?? 1.2;
  const maxPaths = options.maxPaths ?? MAX_PATHS;
  if (!(spacing >= 1.5)) throw new RangeError('Шаг штриховки для тона должен быть не меньше 1,5 мм');
  const angle = (angleDeg * Math.PI) / 180;
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const nx = -dy;
  const ny = dx;
  const cx = fit.x0 + fit.w / 2;
  const cy = fit.y0 + fit.h / 2;
  const tHalf = (fit.w * Math.abs(nx) + fit.h * Math.abs(ny)) / 2;
  const sHalf = (fit.w * Math.abs(dx) + fit.h * Math.abs(dy)) / 2;
  const step = Math.max(0.35, Math.min(0.7, spacing / 12));
  const count = Math.max(2, Math.ceil((2 * sHalf) / step));
  const eps = 1e-6;
  const minRun2 = minRun * minRun;
  const paths = [];

  const darknessAt = (u, v) => {
    if (u < fit.x0 - eps || u > fit.x0 + fit.w + eps || v < fit.y0 - eps || v > fit.y0 + fit.h + eps) return -1;
    const px = ((u - fit.x0) / fit.w) * pw - 0.5;
    const py = ((v - fit.y0) / fit.h) * ph - 0.5;
    const g = sampleGray(gray, pw, ph, px, py);
    return invert ? g / 255 : 1 - g / 255;
  };

  for (let li = 0; li < TONE_LAYERS.length; li += 1) {
    const layer = TONE_LAYERS[li];
    const layerSpacing = spacing * layer.spacingFactor;
    const first = Math.ceil(-tHalf / layerSpacing) * layerSpacing;
    for (let t = first; t <= tHalf + 1e-9; t += layerSpacing) {
      let runStartU = 0;
      let runStartV = 0;
      let prevU = 0;
      let prevV = 0;
      let inRun = false;
      for (let i = 0; i <= count; i += 1) {
        const s = -sHalf + (2 * sHalf * i) / count;
        const u = cx + s * dx + t * nx;
        const v = cy + s * dy + t * ny;
        const on = darknessAt(u, v) >= layer.threshold;
        if (on) {
          if (!inRun) {
            inRun = true;
            runStartU = u;
            runStartV = v;
          }
          prevU = u;
          prevV = v;
        } else if (inRun) {
          const len2 = (prevU - runStartU) ** 2 + (prevV - runStartV) ** 2;
          if (len2 >= minRun2) paths.push([[runStartU, runStartV], [prevU, prevV]]);
          inRun = false;
        }
      }
      if (inRun) {
        const len2 = (prevU - runStartU) ** 2 + (prevV - runStartV) ** 2;
        if (len2 >= minRun2) paths.push([[runStartU, runStartV], [prevU, prevV]]);
      }
      if (paths.length > maxPaths) {
        const e = new Error(`Слишком много штрихов (${paths.length}). Увеличьте шаг штриховки или уменьшите область.`);
        e.code = 'TOO_MANY_PATHS';
        throw e;
      }
    }
    if (onProgress) onProgress((li + 1) / TONE_LAYERS.length);
  }
  return paths;
}

/**
 * Бинарная маска → контуры и штриховка. Чистая функция.
 * Возвращает {paths, contourCount, hatchCount}.
 */
export function maskToPaths(mask, pw, ph, fit, options = {}) {
  const spacing = options.hatchSpacing ?? 8;
  const angle = options.hatchAngle ?? -45;
  const simplify = options.simplify ?? 0.35;
  const drawOutline = options.outline !== false;
  const loopsPx = traceMaskContours(mask, pw, ph);
  const loopsMm = [];
  for (const loop of loopsPx) {
    const pts = loop.map(([x, y]) => [fit.x0 + (x / pw) * fit.w, fit.y0 + (y / ph) * fit.h]);
    const simp = simplifyClosed(pts, simplify);
    if (simp.length >= 3) loopsMm.push(simp);
  }
  const paths = [];
  if (drawOutline) {
    for (const loop of loopsMm) {
      const closed = loop.concat([loop[0]]);
      if (closed.length >= 4) paths.push(closed);
    }
  }
  const hatch = hatchRings(loopsMm, spacing, angle);
  for (const [x1, y1, x2, y2] of hatch) {
    if (Math.hypot(x2 - x1, y2 - y1) >= 0.25) paths.push([[x1, y1], [x2, y2]]);
  }
  if (paths.length > MAX_PATHS) {
    const e = new Error(`Слишком много траекторий (${paths.length}). Увеличьте шаг штриховки, упростите рисунок или уменьшите разрешение.`);
    e.code = 'TOO_MANY_PATHS';
    throw e;
  }
  return { paths, contourCount: drawOutline ? loopsMm.length : 0, hatchCount: paths.length - (drawOutline ? loopsMm.length : 0) };
}

/** Рисует изображение на белом фоне и возвращает яркость и размеры уменьшенной копии. */
export function renderToGray(source, maxDim = 1400) {
  const { image, width, height } = source;
  if (!(width > 0) || !(height > 0)) throw new Error('Не удалось определить размер изображения');
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const pw = Math.max(2, Math.round(width * scale));
  const ph = Math.max(2, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = pw;
  canvas.height = ph;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, pw, ph);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, pw, ph);
  const data = ctx.getImageData(0, 0, pw, ph).data;
  const gray = new Float32Array(pw * ph);
  for (let i = 0, p = 0; i < gray.length; i += 1, p += 4) {
    // Альфа уже смешана с белым фоном канвой.
    gray[i] = 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
  }
  return { gray, pw, ph, scale };
}

/** Загружает File/Blob/URL в HTMLImageElement. */
export function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let url = null;
    if (typeof src === 'string') {
      img.src = src;
    } else {
      url = URL.createObjectURL(src);
      img.src = url;
    }
    img.onload = () => {
      if (url) URL.revokeObjectURL(url);
      resolve({ image: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height });
    };
    img.onerror = () => {
      if (url) URL.revokeObjectURL(url);
      reject(new Error('Не удалось открыть изображение. Проверьте формат файла.'));
    };
  });
}

/**
 * Главная функция растрового анализа.
 * options: { areaW, areaH, fitMode, style: 'logo'|'tone', threshold: number|null, invert,
 *            outline, hatchSpacing, hatchAngle, despeckle (мм²), simplify (мм), toneSpacing }
 */
export async function analyzeRaster(source, options, onProgress = () => {}) {
  const opts = {
    fitMode: 'fit', style: 'logo', threshold: null, invert: false, outline: true,
    hatchSpacing: 8, hatchAngle: -45, despeckle: 2, simplify: 0.35, ...options,
  };
  onProgress(0.03, 'Подготовка изображения');
  await new Promise((r) => setTimeout(r, 0));
  const maxDim = opts.style === 'tone' ? 1000 : 1500;
  const { gray, pw, ph } = renderToGray(source, maxDim);
  const fit = computeFit(pw, ph, opts.areaW, opts.areaH, opts.fitMode);
  onProgress(0.12, opts.style === 'tone' ? 'Расчёт тоновой штриховки' : 'Выделение контуров');

  if (opts.style === 'tone') {
    const pathsTone = toneHatch(gray, pw, ph, fit, {
      hatchSpacing: opts.hatchSpacing, hatchAngle: opts.hatchAngle, invert: opts.invert,
      minRun: opts.minRun ?? 1.2,
    }, (f) => onProgress(0.12 + f * 0.78, 'Расчёт тоновой штриховки'));
    const paths = pathsTone.map((p) => ({ points: p, kind: 'tone' }));
    if (!paths.length) throw new Error('На изображении нет тёмных участков для рисования. Проверьте яркость или включите инверсию.');
    onProgress(1, 'Готово');
    return { paths, fit, meta: { mode: 'raster-tone', sourceWidth: source.width, sourceHeight: source.height, rasterWidth: pw, rasterHeight: ph } };
  }

  let threshold = opts.threshold;
  if (threshold === null || threshold === undefined) threshold = otsuThreshold(gray);
  threshold = Math.max(0, Math.min(255, Math.round(threshold)));
  const mask = thresholdMask(gray, threshold, opts.invert);
  await new Promise((r) => setTimeout(r, 0));
  const areaMm2PerPx = (fit.w / pw) * (fit.h / ph);
  const minPx = Math.ceil((opts.despeckle ?? 0) / Math.max(1e-9, areaMm2PerPx));
  if (minPx > 1) despeckleMask(mask, pw, ph, minPx);
  let ones = 0;
  for (let i = 0; i < mask.length; i += 1) ones += mask[i];
  if (ones === 0) throw new Error('После порога не осталось тёмных участков. Сдвиньте порог или включите инверсию.');
  onProgress(0.3, 'Трассировка контуров и штриховка');
  await new Promise((r) => setTimeout(r, 0));
  const shaped = maskToPaths(mask, pw, ph, fit, opts);
  const paths = shaped.paths.map((p, i) => ({
    points: p,
    kind: i < shaped.contourCount ? 'contour' : 'hatch',
  }));
  if (!paths.length) throw new Error('Не удалось построить траектории: изображение слишком тонкое или мелкое.');
  onProgress(1, 'Готово');
  return {
    paths, fit, threshold,
    meta: { mode: 'raster-logo', sourceWidth: source.width, sourceHeight: source.height, rasterWidth: pw, rasterHeight: ph, threshold, contourCount: shaped.contourCount, hatchCount: shaped.hatchCount },
  };
}
