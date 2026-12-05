import { checkText, restoreTextPaths } from './ocr.js';

const $ = id => document.getElementById(id);
const fileInput = $('file');
const status = $('status');
const download = $('download');
const stop = $('stop');
const heatmap = $('heatmap');
const views = [...document.querySelectorAll('[data-view]')];
const steps = [...document.querySelectorAll('[data-step]')];
const stepLabels = ['Đang phân tích ảnh', 'Đang phác thảo SVG', 'Đang kiểm tra và hoàn thiện'];
const integer = new Intl.NumberFormat('vi-VN');
const percent = new Intl.NumberFormat('vi-VN', {
  style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 2,
});
let run;

function selectView(view) {
  for (const button of views) {
    const active = button.dataset.view === view;
    button.setAttribute('aria-pressed', String(active));
    $(button.dataset.view).hidden = !active;
  }
}

function freeRun(current) {
  if (!current) return;
  current.worker?.terminate();
  URL.revokeObjectURL(current.originalUrl);
  if (current.best) URL.revokeObjectURL(current.best.url);
  if (current.gridDraftUrl) URL.revokeObjectURL(current.gridDraftUrl);
}

function updateSteps(active, completed = false) {
  for (const [index, step] of steps.entries()) {
    step.classList.toggle('done', completed || index < active);
    if (!completed && index === active) step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  }
}

function showPhase(index, description) {
  $('steps').hidden = false;
  updateSteps(index);
  status.textContent = stepLabels[index] + ' · ' + description;
}

function resetView() {
  $('text-audit').hidden = true;
  $('text-audit-lines').replaceChildren();
  $('steps').hidden = true;
  $('draft').hidden = true;
  updateSteps(-1);
  redisplayOriginal(false);
  $('metrics').hidden = true;
  $('vector').hidden = true;
  $('vector').removeAttribute('src');
  $('placeholder').hidden = false;
  download.hidden = true;
  download.removeAttribute('href');
  stop.hidden = true;
  $('source').textContent = '';
  heatmap.width = 0;
  heatmap.height = 0;
  for (const button of views.slice(1)) button.disabled = true;
  selectView('preview');
}

function redisplayOriginal(visible) {
  $('original').hidden = !visible;
  $('empty').hidden = visible;
  if (!visible) {
    $('dimensions').textContent = '';
    $('original').removeAttribute('src');
  }
}

function canvasFor(width, height) {
  const canvas = new OffscreenCanvas(width, height);
  return canvas.getContext('2d', { willReadFrequently: true });
}

function bitmapElement(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(Error('Ảnh hoặc SVG không hiển thị được.'));
    image.src = url;
  });
}

function luminance(data) {
  const values = new Uint8Array(data.length / 4);
  for (let i = 0, offset = 0; i < values.length; i++, offset += 4) {
    const alpha = data[offset + 3] / 255;
    const rgb = (54 * data[offset] + 183 * data[offset + 1] + 19 * data[offset + 2]) / 256;
    values[i] = Math.round(rgb * alpha + 127 * (1 - alpha));
  }
  return values;
}

function prepareDetail(source, width, height) {
  const light = luminance(source);
  const weights = new Uint8Array(light.length);
  const step = Math.max(1, Math.round(Math.min(width, height) / 170));
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      const offset = i * 4;
      const r = source[offset], g = source[offset + 1], b = source[offset + 2];
      const color = Math.max(r, g, b) - Math.min(r, g, b);
      const nx = x + step < width ? i + step : i;
      const ny = y + step < height ? i + step * width : i;
      const gradient = Math.abs(light[nx] - light[i]) + Math.abs(light[ny] - light[i]);
      weights[i] = Math.min(255, Math.round((Math.max(0, color - 10) * 0.8 + gradient * 2.5)
        * source[offset + 3] / 255));
    }
  }
  return { light, weights, width, step };
}

// Compare every pixel on black and white. Fully transparent RGB is immaterial.
function compare(source, result, reference) {
  let total = 0;
  let foreground = 0;
  let exact = 0;
  let detailColor = 0;
  let detailContrast = 0;
  let weightSum = 0;
  const maxPixelError = 6 * 255 * 255;
  const { light, weights, width, step } = reference;
  const resultLight = luminance(result);
  const errors = new Uint8Array(source.length / 4);
  for (let offset = 0; offset < source.length; offset += 4) {
    const sa = source[offset + 3];
    const ra = result[offset + 3];
    const whiteOffset = 255 * (ra - sa);
    let error = 0;
    for (let channel = 0; channel < 3; channel++) {
      const blackDelta = source[offset + channel] * sa - result[offset + channel] * ra;
      error += Math.abs(blackDelta) + Math.abs(blackDelta + whiteOffset);
    }
    if (sa || ra) foreground++;
    if (!error) exact++;
    total += error;
    const i = offset / 4;
    const weight = weights[i];
    if (weight) {
      const nx = i % width + step < width ? i + step : i;
      const ny = i + step * width < light.length ? i + step * width : i;
      const delta = light[i] - resultLight[i];
      detailContrast += weight * (Math.abs(light[nx] - resultLight[nx] - delta)
        + Math.abs(light[ny] - resultLight[ny] - delta));
      detailColor += weight * error;
      weightSum += weight;
    }
    errors[i] = Math.round(error / (6 * 255));
  }
  const global = total / (errors.length * maxPixelError);
  const detail = weightSum
    ? 0.82 * detailColor / (weightSum * maxPixelError)
      + 0.18 * detailContrast / (weightSum * 4 * 255)
    : global;
  return {
    global,
    detail,
    subject: foreground ? total / (foreground * maxPixelError) : 0,
    exact: exact / errors.length,
    errors,
  };
}

function showHeatmap(errors, width, height, step) {
  heatmap.width = width;
  heatmap.height = height;
  const context = heatmap.getContext('2d');
  const pixels = context.createImageData(width, height);
  for (let i = 0; i < errors.length; i++) {
    const delta = errors[i];
    const offset = i * 4;
    pixels.data[offset] = 89;
    pixels.data[offset + 1] = 23;
    pixels.data[offset + 2] = 143;
    pixels.data[offset + 3] = Math.min(255, delta * 5);
  }
  context.putImageData(pixels, 0, 0);
  if (step) {
    context.beginPath();
    for (let x = step; x < width; x += step) {
      context.moveTo(x + 0.5, 0);
      context.lineTo(x + 0.5, height);
    }
    for (let y = step; y < height; y += step) {
      context.moveTo(0, y + 0.5);
      context.lineTo(width, y + 0.5);
    }
    context.strokeStyle = 'rgba(23, 102, 79, .55)';
    context.stroke();
  }
}

function showGridDraft(current, svg) {
  const previous = current.gridDraftUrl;
  current.gridDraftUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  $('vector').src = current.gridDraftUrl;
  $('vector').hidden = false;
  $('placeholder').hidden = true;
  $('draft').hidden = false;
  if (previous) URL.revokeObjectURL(previous);
}

function showBest(current) {
  const { best, width, height } = current;
  $('vector').src = best.url;
  if (current.gridDraftUrl) {
    URL.revokeObjectURL(current.gridDraftUrl);
    current.gridDraftUrl = null;
  }
  $('vector').hidden = false;
  $('draft').hidden = false;
  $('placeholder').hidden = true;
  $('source').textContent = best.svg;
  for (const button of views.slice(1)) button.disabled = false;
  $('pixel-count').textContent = integer.format(width * height);
  $('global-error').textContent = percent.format(best.score.global);
  $('subject-error').textContent = percent.format(best.score.subject);
  $('detail-error').textContent = percent.format(best.score.detail);
  $('exact').textContent = percent.format(best.score.exact);
  $('metrics').hidden = false;
  if (!$('difference').hidden) showHeatmap(best.score.errors, width, height, current.gridStep);
}

async function evaluate(current, svg, maximumGlobal = Infinity) {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  let retained = false;
  try {
    const bitmap = await bitmapElement(url);
    if (run !== current || current.stopped) return;
    const context = current.rendering;
    context.clearRect(0, 0, current.width, current.height);
    context.drawImage(bitmap, 0, 0, current.width, current.height);
    const pixels = context.getImageData(0, 0, current.width, current.height).data;
    const score = compare(current.source, pixels, current.detail);
    if (score.global > maximumGlobal) return;
    const rank = current.tiles === 1 ? 0.6 * score.global + 0.4 * score.detail : score.global;
    if (!current.best || rank < current.best.rank
      || (rank === current.best.rank && svg.length < current.best.svg.length)) {
      if (current.best) URL.revokeObjectURL(current.best.url);
      current.best = { url, svg, score, rank };
      retained = true;
      showBest(current);
    }
  } finally {
    if (!retained) URL.revokeObjectURL(url);
  }
}

function finish(current, message, completed = false) {
  if (run !== current) return;
  current.worker?.terminate();
  current.worker = null;
  current.rendering = null;
  current.source = null;
  current.detail = null;
  stop.hidden = true;
  if (completed) {
    updateSteps(steps.length, true);
    $('draft').hidden = true;
  } else {
    for (const step of steps) step.removeAttribute('aria-current');
  }
  if (current.best) {
    download.textContent = completed ? (current.textNeedsReview ? 'Tải SVG cần kiểm tra' : 'Tải SVG') : 'Tải bản tạm';
    download.href = current.best.url;
    download.download = current.name;
    download.hidden = false;
  }
  status.textContent = message;
}

function showTextAudit(rows) {
  $('text-audit').hidden = false;
  const list = $('text-audit-lines');
  list.replaceChildren();
  if (!rows) {
    $('text-audit-summary').textContent = 'Chưa chạy được OCR. Hãy kiểm tra chữ trực tiếp trong Preview nếu ảnh có chữ.';
    return;
  }
  const count = rows.filter(row => row.matched).length;
  $('text-audit-summary').textContent = rows.length
    ? `OCR đọc trùng ${count}/${rows.length} dòng đã nhận diện.`
    : 'OCR chưa nhận diện được dòng chữ nào đủ rõ để đối chiếu.';
  for (const row of rows) {
    const item = document.createElement('li');
    item.textContent = row.matched
      ? `Khớp · ${row.original}`
      : `Cần kiểm tra · Gốc: ${row.original} · SVG: ${row.result || 'chưa đọc được'}`;
    list.appendChild(item);
  }
}

async function complete(current) {
  if (!current.best) {
    finish(current, 'Không có bản SVG hiển thị được để so sánh.');
    return;
  }
  showPhase(2, 'Đang đọc và đối chiếu chữ tiếng Việt…');
  let timer;
  let expired = false;
  const active = () => run === current && !current.stopped && !expired;
  let rows = null;
  try {
    rows = await Promise.race([
      checkText(current.originalUrl, current.best.url, current.width, current.height, active, async bounds => {
        const previous = current.best;
        const svg = restoreTextPaths(previous.svg, current.source, current.width, current.height, bounds);
        if (!svg) return null;
        showPhase(2, 'Đang giữ lại nét chữ từ ảnh gốc và kiểm tra lần hai…');
        await checkCandidate(current, svg, previous.score.global);
        return current.best !== previous ? current.best.url : null;
      }),
      new Promise(resolve => {
        timer = setTimeout(() => { expired = true; resolve(null); }, 40000);
      }),
    ]);
  } catch {
    // A failed OCR check does not discard the pixel-matched vector.
  } finally {
    clearTimeout(timer);
  }
  if (run !== current || current.stopped) return;
  showTextAudit(rows);
  current.textNeedsReview = Boolean(rows?.some(row => !row.matched));
  const cells = current.cells ? ` Đã đối chiếu ${current.cells} ô.` : '';
  const grid = current.best.svg.includes('id="luoi-svg"') ? ' Bản được chọn dựng theo lưới.' : '';
  finish(current, `Đã chọn bản sát nhất trong ${current.checked} bản SVG đã kiểm tra · ${current.tiles} vùng ảnh.${cells}${grid}`, true);
}

async function checkCandidate(current, svg, maximumGlobal) {
  try {
    await evaluate(current, svg, maximumGlobal);
    current.checked++;
  } catch {
    // Other valid candidates may still be compared and exported.
  }
}

function monitor(current) {
  let pending = Promise.resolve();
  current.worker.onmessage = ({ data }) => {
    if (run !== current || current.stopped) return;
    pending = pending.then(async () => {
      if (run !== current || current.stopped) return;
      switch (data.type) {
        case 'start':
          current.count = data.candidates;
          current.tiles = data.tiles;
          current.gridStep = data.gridStep;
          showPhase(1, data.gridStep ? 'Đang dựng các ô theo tọa độ ảnh gốc…' : `Đang dựng ${data.tiles} vùng ảnh…`);
          break;
        case 'grid-draft':
          showGridDraft(current, data.svg);
          showPhase(1, `Đã dựng ${data.completed}/${data.total} ô của bản tạm.`);
          break;
        case 'candidate': {
          const phase = data.index === current.count ? 2 : 1;
          const progress = `${data.index}/${current.count}`;
          showPhase(phase, `Đang so bản ${progress} với ảnh gốc…`);
          await checkCandidate(current, data.svg);
          if (run === current && !current.stopped) {
            showPhase(phase, `Đã xử lý ${progress} bản SVG.`);
          }
          break;
        }
        case 'done':
          if (data.canRefine && current.best) {
            showPhase(2, 'Đang đối chiếu từng ô và sửa các vùng lệch…');
            current.worker.postMessage({
              type: 'refine', svg: current.best.svg,
              errors: current.best.score.errors, weights: current.detail.weights,
            });
          } else {
            await complete(current);
          }
          break;
        case 'refinement': {
          current.cells = data.cells;
          const maximumGlobal = current.best.score.global;
          for (const svg of data.svgs) {
            if (run !== current || current.stopped) return;
            await checkCandidate(current, svg, maximumGlobal);
          }
          if (run === current && !current.stopped) await complete(current);
          break;
        }
        case 'error':
          finish(current, data.message);
          break;
      }
    });
  };
  current.worker.onerror = () => finish(current, 'Không thể chạy bộ vector hóa.');
}

async function load(file) {
  if (!file) return;
  freeRun(run);
  run = null;
  resetView();
  if (!/^image\/(png|jpeg|webp|gif|bmp|avif)$/.test(file.type)) {
    status.textContent = 'Hãy chọn ảnh PNG, JPEG, WebP, GIF, BMP hoặc AVIF.';
    return;
  }
  if (file.size > 32 * 1024 * 1024) {
    status.textContent = 'Ảnh vượt quá 32 MB.';
    return;
  }
  const current = {
    originalUrl: URL.createObjectURL(file),
    name: file.name.replace(/\.[^.]+$/, '') + '.svg',
    source: null, rendering: null, best: null, worker: null, stopped: false, checked: 0,
  };
  run = current;
  showPhase(0, 'Đang đọc ảnh gốc…');
  try {
    const image = await bitmapElement(current.originalUrl);
    if (current !== run) return;
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height || width * height > 12000000 || Math.max(width, height) > 8192) {
      throw Error('Ảnh phải tối đa 12 triệu pixel và mỗi cạnh không quá 8.192 pixel.');
    }
    current.width = width;
    current.height = height;
    const context = canvasFor(width, height);
    context.drawImage(image, 0, 0);
    current.source = context.getImageData(0, 0, width, height).data;
    context.canvas.width = 1;
    current.detail = prepareDetail(current.source, width, height);
    current.rendering = canvasFor(width, height);
    $('original').src = current.originalUrl;
    $('dimensions').textContent = `${integer.format(width)} × ${integer.format(height)}`;
    redisplayOriginal(true);
    current.worker = new Worker(new URL('./trace-worker.js', import.meta.url));
    monitor(current);
    stop.hidden = false;
    const pixels = current.source.slice().buffer;
    current.worker.postMessage({ width, height, pixels }, [pixels]);
  } catch (error) {
    finish(current, error.message || 'Không thể đọc ảnh này.');
  }
}

for (const button of views) {
  button.addEventListener('click', () => {
    const { view } = button.dataset;
    selectView(view);
    if (view === 'difference' && run?.best) {
      showHeatmap(run.best.score.errors, run.width, run.height, run.gridStep);
    }
  });
}
fileInput.addEventListener('change', () => {
  const file = fileInput.files[0];
  fileInput.value = '';
  load(file);
});
stop.addEventListener('click', () => {
  if (!run) return;
  run.stopped = true;
  finish(run, run.best
    ? 'Đã dừng. Có thể tải bản tốt nhất trong số các bản đã kiểm tra.'
    : 'Đã dừng xử lý.');
});

const drop = $('drop');
drop.addEventListener('dragover', event => {
  event.preventDefault();
  drop.classList.add('drag');
});
drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
drop.addEventListener('drop', event => {
  event.preventDefault();
  drop.classList.remove('drag');
  load(event.dataTransfer.files[0]);
});
