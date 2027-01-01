// Интерфейс приложения: загрузка картинки, настройки, сборка G-code, предпросмотр и симуляция.
import {
  DEFAULT_PARAMS, deriveGeometry, validateLayout, inspectReach,
} from './kinematics.js';
import {
  generateGcode, defaultParkPoint, DEFAULT_MOTION, fmt,
} from './gcode.js';
import { importSvgVector, loadSvgAsImage } from './svg-import.js';
import { analyzeRaster, loadImage } from './raster.js';
import { WallPreview, buildTimeline } from './preview.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sleepFrame = () => new Promise((r) => setTimeout(r, 0));

const state = {
  source: null,
  svgImage: null,
  svgImageFor: null,
  rasterImage: null,
  rasterImageFor: null,
  result: null,
  timeline: null,
  simT: 0,
  playing: false,
  speed: 20,
  lastFrame: 0,
  raf: 0,
  buildSeq: 0,
  building: false,
  pendingBuild: false,
  dirty: false,
  debounceTimer: 0,
  gcodeBlob: null,
  hangBlob: null,
  gcodeName: 'drawing-mural.gcode',
  hangName: 'drawing-hang.gcode',
  progressSeq: 0,
};

let preview = null;
let toastTimer = 0;

/* ─────────────────────────── вспомогательные ─────────────────────────── */

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function showNote(type, message) {
  const el = $('validationBox');
  if (!message) { el.className = 'note hidden'; el.textContent = ''; return; }
  el.className = `note ${type}`;
  el.textContent = message;
}

function friendlyError(err) {
  const code = err?.code;
  const base = err?.message || 'Не удалось построить траектории.';
  if (code === 'OUT_OF_REACH') return `${base} Уменьшите ширину, увеличьте отступы или расстояние между креплениями.`;
  if (code === 'TOO_MANY_PATHS' || code === 'OUT_OF_AREA' || code === 'BELT_TOO_SHORT' || code === 'BELT_TOO_LONG' || code === 'EMPTY_IMAGE') return base;
  if (/Failed to fetch|NetworkError/i.test(base)) return 'Не удалось прочитать файл. Если вы открыли index.html напрямую, запустите приложение командой npm start.';
  return base;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1).replace('.', ',')} КБ`;
  return `${(n / 1024 / 1024).toFixed(2).replace('.', ',')} МБ`;
}

function fmtLength(mm) {
  if (mm >= 1000) return `${(mm / 1000).toFixed(2).replace('.', ',')} м`;
  return `${Math.round(mm)} мм`;
}

function fmtDurationShort(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m} мин ${String(rem).padStart(2, '0')} с`;
  return `${Math.floor(m / 60)} ч ${String(m % 60).padStart(2, '0')} мин`;
}

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function safeFileName() {
  const base = (state.source?.name || 'mural').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'mural';
  return base;
}

/* ─────────────────────────── сбор настроек ─────────────────────────── */

function inputNumber(id) {
  const el = $(id);
  const v = Number(String(el.value).replace(',', '.'));
  if (!Number.isFinite(v)) throw new Error(`Поле «${el.closest('.field')?.querySelector('label')?.textContent || id}» должно быть числом.`);
  return v;
}

function readConfig() {
  const anchorDistance = inputNumber('anchorDistance');
  const areaWidth = inputNumber('areaWidth');
  const areaHeight = inputNumber('areaHeight');
  const topMargin = inputNumber('topMargin');
  const microsteps = Number($('microsteps').value);
  const params = {
    ...DEFAULT_PARAMS,
    anchorDistance,
    pulleyDiameter: inputNumber('pulleyDiameter'),
    pulleyAxisDistance: inputNumber('pulleyAxisDistance'),
    comOffset: inputNumber('comOffset'),
    beltStandoff: inputNumber('beltStandoff'),
    mass: inputNumber('mass'),
    beltElongation: inputNumber('elongation5') * 1e-5,
    microsteps,
    homingBeltLength: 40,
  };
  const layout = {
    x: (anchorDistance - areaWidth) / 2,
    y: topMargin,
    width: areaWidth,
    height: areaHeight,
  };
  const hatchAngle = Number($('hatchAngle').value);
  const plot = {
    forceRaster: $('forceRaster').checked,
    style: $('rasterStyle').value,
    threshold: $('thresholdAuto').checked ? null : inputNumber('threshold'),
    invert: $('invert').checked,
    outline: $('outline').checked,
    despeckle: Math.max(0, inputNumber('despeckle')),
    hatchSpacing: inputNumber('hatchSpacing'),
    hatchAngle,
    simplify: inputNumber('simplify'),
    fitMode: 'fit',
  };
  const motion = {
    drawSpeed: inputNumber('drawSpeed'),
    travelSpeed: inputNumber('travelSpeed'),
    penDownDwell: inputNumber('penDownDwell'),
    penUpDwell: inputNumber('penUpDwell'),
    penDownS: inputNumber('penDownS'),
    minBeltLength: DEFAULT_MOTION.minBeltLength,
    maxBeltLength: DEFAULT_MOTION.maxBeltLength,
  };
  return { params, layout, plot, motion };
}

function updateLayoutInfo() {
  const el = $('layoutInfo');
  try {
    const cfg = readConfig();
    const geo = deriveGeometry(cfg.params);
    const val = validateLayout(cfg.layout, geo);
    if (!val.ok) {
      el.textContent = `Область пока не помещается: ${val.errors[0]}`;
      el.style.color = 'var(--warn)';
      return;
    }
    const reach = inspectReach(cfg.layout, geo);
    const side = cfg.layout.x;
    el.style.color = '';
    el.textContent = `Область: X=${Math.round(cfg.layout.x)}…${Math.round(cfg.layout.x + cfg.layout.width)} мм, Y=${Math.round(cfg.layout.y)}…${Math.round(cfg.layout.y + cfg.layout.height)} мм. По бокам по ${Math.round(side)} мм. Ремни: ${Math.round(reach.minLeft)}…${Math.round(reach.maxLeft)} / ${Math.round(reach.minRight)}…${Math.round(reach.maxRight)} мм. Наклон до ${reach.maxTiltDeg.toFixed(0)}°.`;
  } catch (e) {
    el.textContent = e.message;
    el.style.color = 'var(--warn)';
  }
}

function updateSliderOutputs() {
  $('hatchSpacingValue').textContent = `${String($('hatchSpacing').value).replace('.', ',')} мм`;
  $('simplifyValue').textContent = Number($('simplify').value).toFixed(2).replace('.', ',');
  const auto = $('thresholdAuto').checked;
  $('threshold').disabled = auto;
  $('thresholdValue').textContent = auto ? 'авто' : $('threshold').value;
  const m = $('threshold').value;
  const pct = Math.round((Number(m) / 255) * 100);
  $('thresholdValue').textContent = auto ? 'авто' : `${m} (${pct}%)`;
}

/** Какие элементы управления относятся к растру, а какие — к векторному SVG. */
function updateRasterControls() {
  const isSvg = state.source?.kind === 'svg';
  const direct = isSvg && !$('forceRaster').checked;
  const style = $('rasterStyle').value;
  const styleField = $('rasterStyle').closest('.field');
  styleField.classList.toggle('hidden', direct);
  const thresholdOn = !direct && style !== 'tone';
  $('thresholdWrap').classList.toggle('hidden', !thresholdOn);
  $('outline').closest('label').classList.toggle('hidden', !thresholdOn);
  $('despeckle').closest('.field').classList.toggle('hidden', !thresholdOn);
  const hint = $('styleHint');
  if (direct) {
    hint.textContent = 'SVG: линии идут по осевым линиям, заливки — штриховкой с выбранным шагом и углом. Контуры заливок не обводятся, если в SVG нет обводки.';
  } else if (style === 'tone') {
    hint.textContent = 'Тоновая штриховка: 4 слоя линий разной плотности по яркости. Порог, контуры и удаление точек здесь не используются.';
  } else if (style === 'logo') {
    hint.textContent = 'Контур + штриховка: тёмные участки обводятся и заполняются штриховкой. Хорошо для логотипов, надписей и плотных силуэтов.';
  } else {
    hint.textContent = 'Авто: высококонтрастная картинка обрабатывается как логотип (контур + штриховка), остальное — тоновой штриховкой. Стиль можно выбрать вручную.';
  }
  $('invert').closest('label').classList.toggle('hidden', direct);
}

function markDirty() {
  state.dirty = true;
  document.querySelector('.actions')?.classList.add('dirty');
}

function clearDirty() {
  state.dirty = false;
  document.querySelector('.actions')?.classList.remove('dirty');
}

function scheduleBuild(delay = 140) {
  markDirty();
  clearTimeout(state.debounceTimer);
  state.debounceTimer = setTimeout(() => {
    if (state.building) { state.pendingBuild = true; return; }
    build();
  }, delay);
}

/* ─────────────────────────── источник ─────────────────────────── */

function sourceKindFromFile(file) {
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  if (type.includes('svg') || name.endsWith('.svg')) return 'svg';
  if (type.startsWith('image/') || /\.(png|jpe?g|webp)$/.test(name)) return 'raster';
  return null;
}

async function useFile(file) {
  const kind = sourceKindFromFile(file);
  if (!kind) { showNote('error', 'Нужен файл SVG, PNG, JPG или WebP.'); return; }
  if (file.size > 20 * 1024 * 1024) { showNote('error', 'Файл больше 20 МБ. Уменьшите картинку перед загрузкой.'); return; }
  try {
    if (kind === 'svg') {
      const text = await file.text();
      if (!/<svg[\s>]/i.test(text)) throw new Error('В файле нет корневого элемента <svg>.');
      state.source = { name: file.name, kind: 'svg', text, size: file.size };
    } else {
      // Проверяем, что браузер действительно может открыть картинку.
      await loadImage(file);
      state.source = { name: file.name, kind: 'raster', file, size: file.size };
    }
    state.result = null;
    state.timeline = null;
    state.playing = false;
    cancelAnimationFrame(state.raf);
    $('sourceMeta').textContent = `${file.name} · ${kind === 'svg' ? 'SVG' : 'растровое изображение'} · ${fmtBytes(file.size)}`;
    updateRasterControls();
    updateResultUI();
    showNote('', '');
    clearDirty();
    scheduleBuild(30);
  } catch (e) {
    showNote('error', `Не удалось открыть файл: ${friendlyError(e)}`);
  }
}

async function useSample(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const name = url.split('/').pop();
    const type = name.endsWith('.svg') ? 'image/svg+xml' : (name.endsWith('.png') ? 'image/png' : 'image/jpeg');
    await useFile(new File([blob], name, { type }));
  } catch (e) {
    showNote('error', 'Не удалось загрузить пример. Запустите приложение через npm start и попробуйте снова.');
    console.error(e);
  }
}

/** Эвристика для режима «Авто»: много чёрного/белого → логотип, плавные тона → фото. */
async function autoRasterStyle(source) {
  try {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 64;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 64, 64);
    ctx.drawImage(source.image, 0, 0, 64, 64);
    const d = ctx.getImageData(0, 0, 64, 64).data;
    let extreme = 0;
    for (let p = 0; p < d.length; p += 4) {
      const g = 0.2126 * d[p] + 0.7152 * d[p + 1] + 0.0722 * d[p + 2];
      if (g < 85 || g > 205) extreme += 1;
    }
    return extreme / (64 * 64) > 0.82 ? 'logo' : 'tone';
  } catch {
    return 'tone';
  }
}

async function ensureRasterSource() {
  if (state.source.kind === 'svg') {
    if (!state.svgImage || state.svgImageFor !== state.source) {
      state.svgImage = await loadSvgAsImage(state.source.text);
      state.svgImageFor = state.source;
    }
    return state.svgImage;
  }
  if (!state.rasterImage || state.rasterImageFor !== state.source) {
    state.rasterImage = await loadImage(state.source.file);
    state.rasterImageFor = state.source;
  }
  return state.rasterImage;
}

/* ─────────────────────────── сборка ─────────────────────────── */

function setGen(show, fraction = 0, text = '') {
  $('genOverlay').classList.toggle('hidden', !show);
  $('genBar').style.width = `${Math.round(clamp(fraction, 0, 1) * 100)}%`;
  if (text) $('genText').textContent = text;
}

function progressFor(seq) {
  return (fraction, text) => {
    if (seq !== state.buildSeq) return;
    $('genBar').style.width = `${Math.round(clamp(fraction, 0, 1) * 100)}%`;
    if (text) $('genText').textContent = text;
  };
}

function countKinds(paths) {
  const k = { stroke: 0, hatch: 0, contour: 0, tone: 0 };
  for (const p of paths) if (p.kind in k) k[p.kind] += 1;
  return k;
}

function invalidateResult(type, message) {
  state.playing = false;
  cancelAnimationFrame(state.raf);
  state.result = null;
  state.timeline = null;
  state.simT = 0;
  state.gcodeBlob = null;
  state.hangBlob = null;
  updateResultUI();
  showNote(type, message);
}

async function build() {
  clearTimeout(state.debounceTimer);
  if (!state.source) {
    showNote('warn', 'Сначала загрузите SVG или картинку.');
    return;
  }
  const seq = ++state.buildSeq;
  const prog = progressFor(seq);
  let cfg;
  try {
    cfg = readConfig();
  } catch (e) {
    invalidateResult('error', friendlyError(e));
    return;
  }
  const geo = deriveGeometry(cfg.params);
  const val = validateLayout(cfg.layout, geo);
  if (!val.ok) {
    invalidateResult('error', `Область рисования не помещается: ${val.errors.join(' ')}`);
    return;
  }
  if (!(cfg.plot.hatchSpacing >= 1.5)) {
    invalidateResult('error', 'Шаг штриховки должен быть не меньше 1,5 мм.');
    return;
  }

  // Останавливаем симуляцию и показываем прогресс.
  state.playing = false;
  cancelAnimationFrame(state.raf);
  state.building = true;
  state.pendingBuild = false;
  state.buildSeq = seq;
  $('buildBtn').disabled = true;
  $('buildBtn').textContent = 'Строю…';
  setGen(true, 0.02, 'Подготовка…');
  showNote('', '');
  await sleepFrame();

  const target = { width: cfg.layout.width, height: cfg.layout.height, fitMode: cfg.plot.fitMode };
  const analysisOptions = {
    hatchSpacing: cfg.plot.hatchSpacing,
    hatchAngle: cfg.plot.hatchAngle,
    simplify: cfg.plot.simplify,
    threshold: cfg.plot.threshold,
    invert: cfg.plot.invert,
    outline: cfg.plot.outline,
    despeckle: cfg.plot.despeckle,
    fitMode: cfg.plot.fitMode,
  };

  try {
    let analysis = null;
    let modeLabel = '';
    const wantVector = state.source.kind === 'svg' && !cfg.plot.forceRaster;
    let fallbackReason = '';

    if (wantVector) {
      prog(0.08, 'Читаю SVG…');
      await sleepFrame();
      const v = await importSvgVector(state.source.text, target, analysisOptions, (f) => prog(0.08 + f * 0.34, 'Разбираю фигуры SVG…'));
      if (seq !== state.buildSeq) return;
      if (v.needsRaster) {
        fallbackReason = v.reason;
      } else {
        analysis = v;
        modeLabel = 'SVG: векторные линии + штриховка заливок';
        prog(0.46, 'Фигуры разобраны');
      }
    }

    if (!analysis) {
      prog(0.48, 'Готовлю растр…');
      await sleepFrame();
      const img = await ensureRasterSource();
      if (seq !== state.buildSeq) return;
      const style = cfg.plot.style === 'auto' ? await autoRasterStyle(img) : cfg.plot.style;
      if (seq !== state.buildSeq) return;
      const rasterOpts = {
        areaW: cfg.layout.width, areaH: cfg.layout.height, fitMode: cfg.plot.fitMode,
        style,
        threshold: cfg.plot.threshold, invert: cfg.plot.invert, outline: cfg.plot.outline,
        hatchSpacing: cfg.plot.hatchSpacing, hatchAngle: cfg.plot.hatchAngle,
        despeckle: cfg.plot.despeckle, simplify: cfg.plot.simplify,
      };
      analysis = await analyzeRaster(img, rasterOpts, (f, text) => prog(0.48 + f * 0.34, text || 'Обрабатываю изображение…'));
      if (seq !== state.buildSeq) return;
      modeLabel = `Растр: ${style === 'tone' ? 'тоновая штриховка' : 'контур + штриховка'}`;
      if (fallbackReason) modeLabel = `SVG → растр (${fallbackReason}) → ${style === 'tone' ? 'тоновая штриховка' : 'контур + штриховка'}`;
    }

    const mapped = analysis.paths;
    const inputPaths = mapped.map((p) => (Array.isArray(p) ? p : p.points));
    if (!inputPaths.length) throw new Error('Не удалось найти линии для рисования. Проверьте контраст картинки и настройки порога.');
    prog(0.86, 'Считаю длины ремней и G-code…');
    await sleepFrame();
    const res = generateGcode({
      paths: inputPaths,
      layout: cfg.layout,
      params: cfg.params,
      motion: cfg.motion,
      sourceName: state.source.name,
    });
    if (seq !== state.buildSeq) return;

    const park = defaultParkPoint(cfg.layout);
    const timeline = buildTimeline(res, park);
    const summaryKinds = countKinds(mapped);
    state.result = {
      ...res,
      modeLabel,
      analysisMeta: analysis.meta || {},
      analysisKinds: summaryKinds,
      sourceName: state.source.name,
      builtAt: new Date(),
    };
    state.timeline = timeline;
    state.simT = timeline.total;
    state.playing = false;
    state.gcodeBlob = new Blob([res.gcode], { type: 'text/plain;charset=utf-8' });
    state.gcodeName = `${safeFileName()}-mural.gcode`;
    const hangText = hangFile(res);
    state.hangBlob = new Blob([hangText], { type: 'text/plain;charset=utf-8' });
    state.hangName = `${safeFileName()}-hang.gcode`;
    clearDirty();
    updateResultUI();
  } catch (e) {
    if (seq !== state.buildSeq) return;
    console.error(e);
    state.result = null;
    state.timeline = null;
    state.playing = false;
    state.gcodeBlob = null;
    state.hangBlob = null;
    updateResultUI();
    showNote('error', friendlyError(e));
  } finally {
    if (seq === state.buildSeq) {
      state.building = false;
      $('buildBtn').disabled = false;
      $('buildBtn').textContent = 'Построить траектории';
      setGen(false);
      if (state.pendingBuild) {
        state.pendingBuild = false;
        setTimeout(() => { if (!state.building) build(); }, 20);
      }
    }
  }
}

function hangFile(res) {
  return [
    '; MURAL WALL PLOTTER - move belts from parking to the hang pose',
    '; Run this ONLY after homing: loops on parking hooks, belts tight, X/Y zeroed to 40 mm.',
    `; After this move, put the belt loops on the two wall pins and let the carriage hang.`,
    'G21',
    'G90',
    'G94',
    'M5',
    res.hang.command,
    'M5',
    '',
  ].join('\n');
}

/* ─────────────────────────── отображение результата ─────────────────────────── */

function currentScene() {
  if (state.result) {
    return {
      layout: state.result.layout,
      params: state.result.params,
      result: state.result,
      timeline: state.timeline,
      simT: state.simT,
    };
  }
  try {
    const cfg = readConfig();
    return { layout: cfg.layout, params: cfg.params, result: null, timeline: null, simT: 0 };
  } catch {
    return null;
  }
}

function refreshPreview() {
  if (!preview) return;
  preview.setScene(currentScene());
}

function updateResultUI() {
  const res = state.result;
  const has = Boolean(res);
  $('emptyHint').classList.toggle('hidden', has);
  $('playBtn').disabled = !has;
  $('simSlider').disabled = !has;
  $('downloadGcode').disabled = !has;
  $('downloadHang').disabled = !has;
  $('copyGcode').disabled = !has;
  $('copyHang').disabled = !has;

  if (!has) {
    for (const id of ['statPaths', 'statLength', 'statTime', 'statSize', 'statLines', 'statTilt']) $(id).textContent = '—';
    $('previewSummary').textContent = 'Загрузите файл и нажмите «Построить траектории». Приложение разложит картинку на линии и штриховку, подставит длины ремней по кинематике и покажет движение каретки.';
    $('gcodeInfo').textContent = 'G-code появится после построения.';
    $('gcodeView').textContent = '—';
    $('hangCommand').textContent = '—';
    $('buildStamp').textContent = '';
    $('playBtn').textContent = '▶';
    $('simLabel').textContent = 'Симуляция рисования';
    $('simTime').textContent = '0:00:00 / 0:00:00';
    $('simSlider').value = '1000';
    refreshPreview();
    return;
  }

  const st = res.stats;
  $('statPaths').textContent = String(st.pathCount);
  $('statPaths').title = `${st.pointCount} точек маршрута`;
  $('statLength').textContent = fmtLength(st.drawDistance);
  $('statTime').textContent = fmtDurationShort(st.seconds);
  $('statSize').textContent = fmtBytes(st.bytes);
  $('statLines').textContent = st.lines.toLocaleString('ru-RU');
  $('statTilt').textContent = `±${st.maxTiltDeg.toFixed(1).replace('.', ',')}°`;

  const k = res.analysisKinds;
  const parts = [];
  if (k.stroke) parts.push(`линий ${k.stroke}`);
  if (k.contour) parts.push(`контуров ${k.contour}`);
  if (k.hatch) parts.push(`штрихов ${k.hatch}`);
  if (k.tone) parts.push(`тоновых штрихов ${k.tone}`);
  $('previewSummary').textContent = `«${res.sourceName}»: ${parts.join(', ') || 'траектории'}. Итог: ${st.pathCount} траекторий, длина рисования ${fmtLength(st.drawDistance)}, холостой ход ${fmtLength(st.travelDistance)}. Режим: ${res.modeLabel}. Область ${Math.round(res.layout.width)}×${Math.round(res.layout.height)} мм, отступ сверху ${Math.round(res.layout.y)} мм, база ${Math.round(res.params.anchorDistance)} мм.`;

  const names = res.sourceName.split('.').pop()?.toUpperCase() || '';
  $('gcodeInfo').textContent = `${state.gcodeName} · ${fmtBytes(st.bytes)} · ${st.lines} строк · источник: ${names}${res.analysisMeta.threshold ? ` · порог ${res.analysisMeta.threshold}` : ''}`;
  const allLines = res.gcode.split('\n');
  const shown = allLines.length > 420 ? allLines.slice(0, 420).join('\n') + `\n; ... показаны первые 420 строк из ${allLines.length}. Полный файл — в кнопке «Скачать G-code».` : res.gcode;
  $('gcodeView').textContent = shown;
  $('gcodeView').scrollTop = 0;

  $('hangCommand').textContent = res.hang.command;
  const t = res.builtAt;
  $('buildStamp').textContent = `сборка ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}`;

  state.simT = clamp(state.simT, 0, state.timeline.total);
  updateSimUI();
  refreshPreview();
}

/* ─────────────────────────── симуляция ─────────────────────────── */

function updateSimUI() {
  const res = state.result;
  if (!res || !state.timeline) return;
  const total = Math.max(1e-9, state.timeline.total);
  const p = clamp(state.simT / total, 0, 1);
  $('simSlider').value = String(Math.round(p * 1000));
  $('simTime').textContent = `${fmtClock(state.simT)} / ${fmtClock(total)}`;
  $('playBtn').textContent = state.playing ? '❚❚' : '▶';
  $('playBtn').setAttribute('aria-label', state.playing ? 'Пауза' : 'Проиграть рисование');
  if (state.playing) $('simLabel').textContent = `Рисуется… ${Math.round(p * 100)}%`;
  else if (p >= 0.999) $('simLabel').textContent = 'Рисунок построен · нажмите ▶, чтобы повторить';
  else if (p <= 0.001) $('simLabel').textContent = 'Готово к симуляции';
  else $('simLabel').textContent = `Пауза · ${Math.round(p * 100)}%`;
}

function drawSimFrame() {
  if (!state.result) return;
  preview.setScene(currentScene());
}

function tick(now) {
  if (!state.playing || !state.result) return;
  const total = state.timeline.total;
  const dt = Math.min(0.15, Math.max(0, (now - state.lastFrame) / 1000));
  state.lastFrame = now;
  state.simT = Math.min(total, state.simT + dt * state.speed);
  updateSimUI();
  drawSimFrame();
  if (state.simT >= total - 1e-9) {
    state.playing = false;
    updateSimUI();
    return;
  }
  state.raf = requestAnimationFrame(tick);
}

function togglePlay() {
  if (!state.result) return;
  const total = state.timeline.total;
  if (state.playing) {
    state.playing = false;
    cancelAnimationFrame(state.raf);
    updateSimUI();
    return;
  }
  if (state.simT >= total - 0.01) state.simT = 0;
  state.playing = true;
  state.lastFrame = performance.now();
  updateSimUI();
  state.raf = requestAnimationFrame(tick);
}

function seekSim(value) {
  if (!state.result) return;
  state.playing = false;
  cancelAnimationFrame(state.raf);
  state.simT = (Number(value) / 1000) * state.timeline.total;
  updateSimUI();
  drawSimFrame();
}

/* ─────────────────────────── вкладки, загрузки, буфер ─────────────────────────── */

function activateTab(name, scroll = false) {
  document.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  if (scroll) $('resultCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function copyText(text, successMessage) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast(successMessage);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-10000px;top:0;';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast(successMessage); } catch { toast('Не удалось скопировать. Выделите текст вручную.'); }
    ta.remove();
  }
}

function downloadBlob(blob, name) {
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  toast(`Файл ${name} сохраняется`);
}

/* ─────────────────────────── события и запуск ─────────────────────────── */

function bindEvents() {
  const dz = $('dropZone');
  const fi = $('fileInput');
  dz.addEventListener('click', () => fi.click());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } });
  fi.addEventListener('change', () => { if (fi.files && fi.files[0]) { useFile(fi.files[0]); fi.value = ''; } });
  for (const type of ['dragenter', 'dragover']) dz.addEventListener(type, (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  for (const type of ['dragleave', 'dragend']) dz.addEventListener(type, () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault(); dz.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) useFile(file);
  });
  // Не даём браузеру открыть файл, если его бросили мимо зоны.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  document.querySelectorAll('[data-sample]').forEach((b) => b.addEventListener('click', () => useSample(b.dataset.sample)));

  // Изменения настроек: обновить подписи и пересобрать после отпускания.
  const controls = document.querySelectorAll('.controls input, .controls select');
  for (const el of controls) {
    if (el.type === 'file') continue;
    el.addEventListener('input', () => {
      updateSliderOutputs();
      updateRasterControls();
      updateLayoutInfo();
      if (el.type === 'checkbox' || el.type === 'number') {
        // Для чисел и чекбоксов ждём change/blur, чтобы не пересобирать на каждый символ.
        if (el.type === 'checkbox') scheduleBuild();
      } else if (el.type === 'range') {
        markDirty();
      }
    });
    el.addEventListener('change', () => {
      updateSliderOutputs();
      updateRasterControls();
      updateLayoutInfo();
      scheduleBuild();
    });
  }

  $('buildBtn').addEventListener('click', () => {
    if (state.building) { state.pendingBuild = true; return; }
    build();
  });
  $('resetBtn').addEventListener('click', () => {
    document.querySelectorAll('.controls input, .controls select').forEach((el) => {
      if (el.type === 'file' || el.dataset.noReset === '1') return;
      if (el.type === 'checkbox') el.checked = el.defaultChecked;
      else if (el.tagName === 'SELECT') el.selectedIndex = Array.from(el.options).findIndex((o) => o.defaultSelected) >= 0 ? Array.from(el.options).findIndex((o) => o.defaultSelected) : 0;
      else el.value = el.defaultValue;
    });
    // value у range/select не всегда совпадает с исходной разметкой — фиксируем явно.
    $('rasterStyle').value = 'auto'; $('thresholdAuto').checked = true; $('threshold').value = '128';
    $('invert').checked = false; $('outline').checked = true; $('hatchAngle').value = '-45'; $('microsteps').value = '8';
    $('simSpeed').value = '20'; state.speed = 20;
    updateSliderOutputs(); updateRasterControls(); updateLayoutInfo(); markDirty();
    if (state.source) scheduleBuild(80);
  });

  $('playBtn').addEventListener('click', togglePlay);
  $('simSlider').addEventListener('input', (e) => seekSim(e.target.value));
  $('simSpeed').addEventListener('change', (e) => { state.speed = clamp(Number(e.target.value) || 20, 1, 60); });

  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => activateTab(b.dataset.tab)));
  document.querySelectorAll('[data-tab-link]').forEach((b) => b.addEventListener('click', () => activateTab(b.dataset.tabLink, true)));

  $('downloadGcode').addEventListener('click', () => downloadBlob(state.gcodeBlob, state.gcodeName));
  $('downloadHang').addEventListener('click', () => downloadBlob(state.hangBlob, state.hangName));
  $('copyGcode').addEventListener('click', () => copyText(state.result?.gcode, 'G-code скопирован целиком'));
  $('copyHang').addEventListener('click', () => copyText(state.result?.hang?.command, 'Команда развески скопирована'));

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement?.tagName || '') && state.result) {
      e.preventDefault();
      togglePlay();
    }
  });
}

function init() {
  preview = new WallPreview($('wallCanvas'), $('canvasHost'));
  bindEvents();
  updateSliderOutputs();
  updateRasterControls();
  updateLayoutInfo();
  updateResultUI();
  // Сразу показываем пример, чтобы приложение не встречало пустым экраном.
  useSample('samples/demo.svg');
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
