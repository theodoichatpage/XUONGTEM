const $ = id => document.getElementById(id);
const fileInput = $('file');
const status = $('status');
const download = $('download');
const stop = $('stop');
const heatmap = $('heatmap');
const views = [...document.querySelectorAll('[data-view]')];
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
}

function resetView() {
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

// Compare every pixel on black and white. Fully transparent RGB is immaterial.
function compare(source, result) {
  let total = 0;
  let foreground = 0;
  let exact = 0;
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
    errors[offset / 4] = Math.round(error / (6 * 255));
  }
  const maxPixelError = 6 * 255 * 255;
  return {
    global: total / (errors.length * maxPixelError),
    subject: foreground ? total / (foreground * maxPixelError) : 0,
    exact: exact / errors.length,
    errors,
  };
}

function showHeatmap(errors, width, height) {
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
}

function showBest(current) {
  const { best, width, height } = current;
  $('vector').src = best.url;
  $('vector').hidden = false;
  $('placeholder').hidden = true;
  $('source').textContent = best.svg;
  for (const button of views.slice(1)) button.disabled = false;
  $('pixel-count').textContent = integer.format(width * height);
  $('global-error').textContent = percent.format(best.score.global);
  $('subject-error').textContent = percent.format(best.score.subject);
  $('exact').textContent = percent.format(best.score.exact);
  $('metrics').hidden = false;
  if (!$('difference').hidden) showHeatmap(best.score.errors, width, height);
}

async function evaluate(current, svg) {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  let retained = false;
  try {
    const bitmap = await bitmapElement(url);
    if (run !== current || current.stopped) return;
    const context = current.rendering;
    context.clearRect(0, 0, current.width, current.height);
    context.drawImage(bitmap, 0, 0, current.width, current.height);
    const pixels = context.getImageData(0, 0, current.width, current.height).data;
    const score = compare(current.source, pixels);
    if (!current.best || score.global < current.best.score.global
      || (score.global === current.best.score.global && svg.length < current.best.svg.length)) {
      if (current.best) URL.revokeObjectURL(current.best.url);
      current.best = { url, svg, score };
      retained = true;
      showBest(current);
    }
  } finally {
    if (!retained) URL.revokeObjectURL(url);
  }
}

function finish(current, message) {
  if (run !== current) return;
  current.worker?.terminate();
  current.worker = null;
  current.rendering = null;
  current.source = null;
  stop.hidden = true;
  if (current.best) {
    download.href = current.best.url;
    download.download = current.name;
    download.hidden = false;
  }
  status.textContent = message;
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
          status.textContent = `Đang vector hóa ${data.tiles} vùng ảnh…`;
          break;
        case 'candidate':
          try {
            await evaluate(current, data.svg);
          } catch {
            current.rejected++;
          }
          if (run === current && !current.stopped) {
            status.textContent = `Đã kiểm tra ${data.index}/${current.count} bản SVG…`;
          }
          break;
        case 'done':
          finish(current, current.best
            ? `Đã chọn bản sát nhất trong ${current.count - current.rejected} bản SVG đã kiểm tra · ${current.tiles} vùng ảnh.`
            : 'Không có bản SVG hiển thị được để so sánh.');
          break;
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
    source: null, rendering: null, best: null, worker: null, stopped: false, rejected: 0,
  };
  run = current;
  status.textContent = 'Đang đọc ảnh gốc…';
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
      showHeatmap(run.best.score.errors, run.width, run.height);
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
