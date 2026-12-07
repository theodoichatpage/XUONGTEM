import { reviewAvailable, requestReview, regionBounds, repairReviewedRegion, regionalError, chatReviewPrompt, readChatReview, makeComparisonPng } from './ai-review.js';
import { checkText, restoreTextPaths, smoothTextPaths } from './ocr.js';
import { reviewToken, setReviewToken, reviewDecision, reviewDownloadLabel } from '/review-gate.js';

const $ = id => document.getElementById(id);
const fileInput = $('file');
const traceMode = $('trace-mode');
const baiduInput = $('baidu-file');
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
const baiduWorkflow = window.parent !== window && new URLSearchParams(location.search).get('workflow') === 'baidu';
if (baiduWorkflow) {
  for (const id of ['workbench-bar', 'workbench-footer', 'original-picker', 'trace-mode-label', 'trace-mode']) {
    $(id).hidden = true;
  }
  status.textContent = 'Đang nhận bản dựng từ Baidu…';
}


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
  current.aiRequest?.abort();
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
  $('ai-review').hidden = true;
  $('ai-controls').hidden = true;
  $('ai-regions').replaceChildren();
  $('ai-check').disabled = false;
  $('ai-chat-apply').disabled = false;
  $('ai-chat-image').disabled = false;
  $('ai-chat-status').textContent = '';
  $('ai-chat-result').value = '';
  $('ai-chat-command').value = '';
  $('ai-chat-command').hidden = true;
  $('ai-chat-command-label').hidden = true;
  $('ai-chat').open = false;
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
  $('baidu-picker').hidden = true;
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
  let strongEdges = 0;
  let brokenEdges = 0;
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
      if (light.length <= 1800000) {
        // Compare the signed edge with one-pixel positional tolerance. This
        // favors continuous boundaries even where the areas have similar colors.
        const across = light[nx] - light[i];
        const down = light[ny] - light[i];
        const horizontal = Math.abs(across) >= Math.abs(down);
        const edge = horizontal ? across : down;
        if (Math.abs(edge) >= 52) {
          const stride = horizontal ? 1 : width;
          const position = horizontal ? i % width : Math.floor(i / width);
          const limit = horizontal ? width : light.length / width;
          const near = position > 0 ? i - stride : i;
          const far = position + 2 * step < limit ? i + 2 * step * stride : i + step * stride;
          const sign = Math.sign(edge);
          const response = Math.max(sign * (resultLight[i + step * stride] - resultLight[i]),
            sign * (resultLight[i] - resultLight[near]),
            sign * (resultLight[far] - resultLight[i + step * stride]));
          strongEdges++;
          if (response < Math.abs(edge) * 0.38) brokenEdges++;
        }
      }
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
    edgesMeasured: strongEdges > 0,
    missingEdges: strongEdges ? brokenEdges / strongEdges : 0,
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
  $('svg-size').textContent = integer.format(best.bytes) + ' byte';
  $('pixel-count').textContent = integer.format(width * height);
  $('global-error').textContent = percent.format(best.score.global);
  $('subject-error').textContent = percent.format(best.score.subject);
  $('detail-error').textContent = percent.format(best.score.detail);
  $('missing-edges').textContent = best.score.edgesMeasured ? percent.format(best.score.missingEdges) : 'Chưa đo';
  $('exact').textContent = percent.format(best.score.exact);
  $('metrics').hidden = false;
  if (!$('difference').hidden) showHeatmap(best.score.errors, width, height, current.gridStep);
}

async function scoreSvg(current, svg) {
  const file = new Blob([svg], { type: 'image/svg+xml' });
  const url = URL.createObjectURL(file);
  try {
    const bitmap = await bitmapElement(url);
    if (run !== current || current.stopped) {
      URL.revokeObjectURL(url);
      return null;
    }
    const context = current.rendering;
    context.clearRect(0, 0, current.width, current.height);
    context.drawImage(bitmap, 0, 0, current.width, current.height);
    const pixels = context.getImageData(0, 0, current.width, current.height).data;
    const score = compare(current.source, pixels, current.detail);
    const rank = current.tiles === 1 ? 0.55 * score.global + 0.35 * score.detail + 0.10 * score.missingEdges : score.global;
    return { url, svg, score, rank, bytes: file.size };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function setBest(current, candidate) {
  if (current.best) URL.revokeObjectURL(current.best.url);
  current.best = candidate;
  showBest(current);
}

function better(candidate, previous) {
  return !previous || candidate.rank < previous.rank
    || (candidate.rank === previous.rank && candidate.svg.length < previous.svg.length);
}

async function evaluate(current, svg, maximumGlobal = Infinity) {
  const candidate = await scoreSvg(current, svg);
  if (!candidate) return;
  if (current.light) {
    const { global, detail, missingEdges } = candidate.score;
    current.lightOptions.push({ svg, bytes: candidate.bytes, global, detail, missingEdges });
  }
  if (candidate.score.global <= maximumGlobal && better(candidate, current.best)) setBest(current, candidate);
  else URL.revokeObjectURL(candidate.url);
}

// Import only static vector content. Rebuild the document so exported SVG cannot
// inherit scripts, external resources, embedded files, CSS selectors or event handlers.
const svgNamespace = 'http://www.w3.org/2000/svg';
const vectorElements = new Set('g defs path rect circle ellipse line polyline polygon text tspan clipPath mask linearGradient radialGradient stop pattern symbol use svg'.split(' '));
const vectorAttributes = new Set(('x y x1 y1 x2 y2 cx cy fx fy fr r rx ry width height viewBox preserveAspectRatio d points transform ' +
  'fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linejoin stroke-linecap stroke-miterlimit stroke-dasharray stroke-dashoffset ' +
  'clip-path clip-rule clipPathUnits mask maskUnits maskContentUnits gradientUnits gradientTransform spreadMethod offset stop-color stop-opacity ' +
  'patternUnits patternContentUnits patternTransform opacity color shape-rendering vector-effect display visibility ' +
  'font-size font-family font-weight font-style text-anchor dominant-baseline letter-spacing dx dy rotate').split(' '));
const localReference = /^url\(\s*#([^\s)'"]+)\s*\)$/;

function normalizeBaidu(text, width, height) {
  const parsed = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = parsed.documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== svgNamespace || parsed.doctype) {
    throw new Error('Tệp cần là một SVG Baidu hợp lệ.');
  }
  const target = document.implementation.createDocument(svgNamespace, 'svg');
  const output = target.documentElement;
  const ids = new Map();
  for (const node of [root, ...root.querySelectorAll('[id]')]) {
    const id = node.getAttribute('id');
    if (id && !ids.has(id)) ids.set(id, 'baidu-' + (ids.size + 1));
  }
  const usedIds = new Set();
  const elements = [[root, output]];
  let drawable = false;

  while (elements.length) {
    const [original, parent] = elements.pop();
    if (original.nodeType === 3) {
      if (parent.localName === 'text' || parent.localName === 'tspan') {
        parent.append(target.createTextNode(original.data));
      }
      continue;
    }
    if (original.namespaceURI !== svgNamespace || !vectorElements.has(original.localName)) continue;
    const copy = target.createElementNS(svgNamespace, original.localName);
    if (/^(path|rect|circle|ellipse|line|polyline|polygon|text|use)$/.test(original.localName)) drawable = true;
    const id = original.getAttribute('id');
    if (ids.has(id) && !usedIds.has(id)) {
      copy.setAttribute('id', ids.get(id));
      usedIds.add(id);
    }
    function copyAttribute(name, value) {
      if (name === 'href' || name === 'xlink:href') {
        if (value.startsWith('#') && ids.has(value.slice(1))) copy.setAttribute('href', '#' + ids.get(value.slice(1)));
        return;
      }
      if (!vectorAttributes.has(name)) return;
      const reference = value.match(localReference);
      if (reference) {
        if (ids.has(reference[1])) copy.setAttribute(name, 'url(#' + ids.get(reference[1]) + ')');
      } else if (!/url\s*\(|[\\@]/i.test(value)) {
        copy.setAttribute(name, value);
      }
    }
    for (const attribute of original.attributes) copyAttribute(attribute.name, attribute.value);
    for (const declaration of (original.getAttribute('style') ?? '').split(';')) {
      const separator = declaration.indexOf(':');
      if (separator > 0) copyAttribute(declaration.slice(0, separator).trim(), declaration.slice(separator + 1).trim());
    }
    parent.append(copy);
    for (const child of [...original.childNodes].reverse()) elements.push([child, copy]);
  }
  if (!drawable) throw new Error('Không tìm thấy đường vector trong SVG đã nhập.');
  const nested = output.firstElementChild;
  if (!nested.hasAttribute('viewBox')) {
    const originalWidth = Number.parseFloat(nested.getAttribute('width'));
    const originalHeight = Number.parseFloat(nested.getAttribute('height'));
    nested.setAttribute('viewBox', `0 0 ${originalWidth > 0 ? originalWidth : width} ${originalHeight > 0 ? originalHeight : height}`);
  }
  nested.removeAttribute('x');
  nested.removeAttribute('y');
  nested.setAttribute('width', width);
  nested.setAttribute('height', height);
  output.setAttribute('width', width);
  output.setAttribute('height', height);
  output.setAttribute('viewBox', `0 0 ${width} ${height}`);
  return new XMLSerializer().serializeToString(output);
}

async function inspectBaidu(current) {
  showPhase(2, 'Đang đo SVG Baidu trên toàn bộ ảnh gốc…');
  try {
    if (current.baiduFile.size > 8 * 1024 * 1024) throw new Error('Tệp SVG vượt 8 MB.');
    const svg = normalizeBaidu(await current.baiduFile.text(), current.width, current.height);
    const result = await scoreSvg(current, svg);
    if (!result) return;
    URL.revokeObjectURL(result.url);
    current.baidu = { svg, score: result.score };
  } catch (error) {
    current.baiduError = error.message;
  }
}

function combineVerifiedRegions(current, baidu, pixel) {
  const { width, height } = current;
  const step = Math.max(24, Math.ceil(Math.max(width, height) / 16));
  const rectangles = [];
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const w = Math.min(step, width - x);
      const h = Math.min(step, height - y);
      let gain = 0;
      let foreground = 0;
      for (let row = y; row < y + h; row++) {
        for (let i = row * width + x; i < row * width + x + w; i++) {
          gain += (pixel.score.errors[i] - baidu.score.errors[i]) * (1 + current.detail.weights[i] / 128);
          if (current.detail.weights[i] >= 30) foreground++;
        }
      }
      if (foreground >= 12 && gain > w * h * 0.5) rectangles.push(`M${x} ${y}h${w}v${h}h-${w}z`);
    }
  }
  if (!rectangles.length) return null;
  const preserved = rectangles.join('');
  const full = `M0 0H${width}V${height}H0z`;
  const outer = `<svg xmlns="${svgNamespace}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`;
  return outer + `<defs><clipPath id="vung-baidu"><path d="${preserved}" shape-rendering="crispEdges"/></clipPath>
    <clipPath id="vung-can-sua"><path d="${full}${preserved}" clip-rule="evenodd" shape-rendering="crispEdges"/></clipPath></defs>
    <g clip-path="url(#vung-baidu)">${baidu.svg}</g><g clip-path="url(#vung-can-sua)">${pixel.svg}</g></svg>`;
}

async function chooseBaidu(current, rows) {
  const baseline = current.best;
  let choice = null;
  for (const svg of [current.baidu.svg, ...current.baiduSvgs]) {
    let candidate;
    try {
      candidate = await scoreSvg(current, svg);
    } catch {
      continue;
    }
    if (!candidate) break;
    current.checked++;
    if (candidate.score.global <= baseline.score.global && candidate.score.detail <= baseline.score.detail
      && better(candidate, baseline) && better(candidate, choice)) {
      if (choice) URL.revokeObjectURL(choice.url);
      choice = candidate;
    } else {
      URL.revokeObjectURL(candidate.url);
    }
  }
  const joint = combineVerifiedRegions(current, current.baidu, baseline);
  if (joint) {
    try {
      const candidate = await scoreSvg(current, joint);
      if (candidate) {
        current.checked++;
        if (candidate.score.global <= baseline.score.global && candidate.score.detail <= baseline.score.detail
          && better(candidate, baseline) && better(candidate, choice)) {
          if (choice) URL.revokeObjectURL(choice.url);
          choice = candidate;
        } else {
          URL.revokeObjectURL(candidate.url);
        }
      }
    } catch {
      // A failed composition leaves the already scored candidates available.
    }
  }
  if (!choice) return rows;
  let nextRows = null;
  let timer;
  let expired = false;
  const active = () => run === current && !current.stopped && !expired;
  try {
    nextRows = await Promise.race([
      checkText(current.originalUrl, choice.url, current.width, current.height, active, async bounds => {
        const revised = restoreTextPaths(choice.svg, current.source, current.width, current.height, bounds);
        if (!revised) return null;
        const candidate = await scoreSvg(current, revised);
        if (!candidate) return null;
        current.checked++;
        if (!active() || candidate.score.global > choice.score.global || candidate.score.detail > baseline.score.detail
          || !better(candidate, choice)) {
          URL.revokeObjectURL(candidate.url);
          return null;
        }
        URL.revokeObjectURL(choice.url);
        choice = candidate;
        return choice.url;
      }),
      new Promise(resolve => { timer = setTimeout(() => { expired = true; resolve(null); }, 40000); }),
    ]);
  } catch {
    // The pixel result remains available when the alternative cannot be checked.
  } finally {
    clearTimeout(timer);
  }
  if (run !== current || current.stopped || !nextRows || rows?.some(row => row.matched
    && !nextRows.some(next => next.matched && next.original === row.original))) {
    URL.revokeObjectURL(choice.url);
    return rows;
  }
  const verdict = choice.svg === current.baidu.svg ? 'Bản Baidu đã qua đối chiếu' : 'Bản Baidu đã sửa và đối chiếu lại';
  current.baiduVerdict = verdict;
  setBest(current, choice);
  return nextRows;
}

function sendBaiduDownload(current) {
  window.parent.postMessage({ type: 'xuongtem:finish-download', href: current.best.url, name: current.name,
    decision: reviewDecision(current.textRows, current.reviewReport) }, location.origin);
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
    download.textContent = completed
      ? reviewDownloadLabel(reviewDecision(current.textRows, current.reviewReport))
      : 'Tải bản tạm';
    download.href = current.best.url;
    download.download = current.name;
    download.hidden = baiduWorkflow;
    if (baiduWorkflow) sendBaiduDownload(current);
    if (completed) void showAiReview(current);
  }
  status.textContent = message;
  if (baiduWorkflow) {
    window.parent.postMessage({ type: 'xuongtem:finish-state', completed }, location.origin);
  }
}

async function showAiReview(current) {
  $('ai-review').hidden = false;
  $('ai-stage').textContent = 'Đang kiểm tra kết nối để so ảnh bằng AI…';
  $('ai-chat-input').textContent = 'Gói gửi ChatGPT so ảnh gốc với bản SVG đang xem.';
  const available = await reviewAvailable();
  if (run !== current || current.stopped) return;
  $('ai-controls').hidden = !available;
  const token = reviewToken();
  if (!available || !token) {
    $('ai-stage').textContent = available
      ? 'Bản nháp · Nhập mã một lần để bật kiểm tra AI tự động trong tab này.'
      : 'Bản nháp · Chưa kết nối được AI phân tích ảnh. Xem kết quả OCR bên dưới.';
    return;
  }
  $('ai-token').value = token;
  await auditCurrent(current, token);
}

async function auditCurrent(current, token) {
  if (!current?.best || current.aiRequest) return;
  const controller = new AbortController();
  current.aiRequest = controller;
  $('ai-check').disabled = $('ai-chat-apply').disabled = true;
  $('ai-stage').textContent = 'Đang dùng AI so ảnh gốc với bản render từ SVG…';
  $('ai-status').textContent = '';
  $('ai-regions').replaceChildren();
  const svg = current.best;
  try {
    const [original, vector] = await Promise.all([bitmapElement(current.originalUrl), bitmapElement(svg.url)]);
    const report = await requestReview(original, vector, current.width, current.height, token, controller.signal);
    if (run !== current || current.stopped || svg !== current.best) return;
    current.reviewReport = report;
    const decision = reviewDecision(current.textRows, report);
    $('ai-stage').textContent = decision === 'passed' ? 'SVG đã qua kiểm tra AI và OCR.'
      : decision === 'needs-review' ? 'SVG cần sửa trước khi dùng.' : 'Bản nháp · Chưa đủ căn cứ để xác nhận.';
    $('ai-status').textContent = report.summary;
    for (const region of report.regions) {
      const entry = document.createElement('li');
      entry.textContent = region.issue + (region.expectedText ? ' · Chữ gốc: ' + region.expectedText : '');
      $('ai-regions').append(entry);
    }
  } catch (error) {
    if (run !== current || controller.signal.aborted) return;
    current.reviewReport = null;
    if (error.status === 401) setReviewToken('');
    $('ai-stage').textContent = 'Bản nháp · Chưa hoàn thành kiểm tra AI.';
    $('ai-status').textContent = error.message || 'Không thể đánh giá SVG bằng AI.';
  } finally {
    current.aiRequest = null;
    if (run === current) {
      $('ai-check').disabled = $('ai-chat-apply').disabled = false;
      download.textContent = reviewDownloadLabel(reviewDecision(current.textRows, current.reviewReport));
      if (baiduWorkflow) sendBaiduDownload(current);
    }
  }
}

function reviewJob(current) {
  if (current.chatJob?.url !== current.best.url) {
    current.chatJob = { id: crypto.randomUUID(), url: current.best.url, reviewUrl: current.best.url };
  }
  return current.chatJob;
}

async function openReview(current, message, getReport) {
  if (!current?.best || current.aiRequest) return;
  const controller = new AbortController();
  current.aiRequest = controller;
  $('ai-check').disabled = true;
  $('ai-chat-apply').disabled = true;
  $('ai-regions').replaceChildren();
  const active = () => run === current && !controller.signal.aborted;
  const { width, height } = current;
  const round = current.aiRound ?? 0;
  current.aiRound = round + 1;
  try {
    const [original, vector] = await Promise.all([
      bitmapElement(current.originalUrl), bitmapElement(current.best.url),
    ]);
    if (!active()) return;
    const report = await getReport(original, vector, width, height, controller.signal);
    if (!active()) return;
    $('ai-stage').textContent = 'Đã nhận phân tích ChatGPT · Đang kiểm tra các vùng được đề xuất.';
    message.textContent = report.summary;
    current.rendering = canvasFor(width, height);
    current.rendering.drawImage(original, 0, 0, width, height);
    current.source = current.rendering.getImageData(0, 0, width, height).data;
    current.detail = prepareDetail(current.source, width, height);
    let repaired = 0;
    for (const [index, region] of report.regions.entries()) {
      if (!active()) return;
      const item = document.createElement('li');
      item.textContent = region.issue;
      if (region.expectedText) item.append(` · AI đọc từ ảnh gốc: ${region.expectedText}`);
      $('ai-regions').append(item);
      const bounds = regionBounds(region, width, height);
      const previous = current.best;
      const svg = repairReviewedRegion(previous.svg, current.source, width, height, region, bounds, round * 5 + index);
      if (!svg) {
        item.append(' · Cần xem lại.');
        continue;
      }
      const candidate = await scoreSvg(current, svg);
      if (!active()) {
        if (candidate) URL.revokeObjectURL(candidate.url);
        return;
      }
      const before = regionalError(previous.score.errors, width, bounds);
      if (!candidate) {
        item.append(' · Giữ nét đang có.');
        continue;
      }
      const after = regionalError(candidate.score.errors, width, bounds);
      if (after >= before || candidate.score.global > previous.score.global
        || (region.kind === 'duong-net' && candidate.score.missingEdges > previous.score.missingEdges)) {
        URL.revokeObjectURL(candidate.url);
        item.append(' · Giữ nét đang có vì bản sửa chưa tốt hơn.');
        continue;
      }
      setBest(current, candidate);
      current.reviewReport = null;
      current.textRows = null;
      download.textContent = reviewDownloadLabel('draft');
      repaired++;
      item.append(` · Đã sửa, sai lệch vùng ${percent.format(before)} → ${percent.format(after)}.`);
      download.href = current.best.url;
      if (baiduWorkflow) sendBaiduDownload(current);
      $('draft').hidden = true;
      $('text-audit').hidden = true;
    }

    $('ai-stage').textContent = `Đã nhận phân tích ChatGPT · Áp dụng ${repaired}/${report.regions.length} vùng sau đối chiếu.`;
    message.textContent = report.summary;
  } catch (error) {
    if (active()) {
      $('ai-stage').textContent = 'Chưa hoàn tất bước phân tích và sửa bằng ChatGPT.';
      message.textContent = error.message || 'Không thể đánh giá bằng AI lúc này.';
    }
  } finally {
    current.aiRequest = null;
    current.rendering = null;
    current.source = null;
    current.detail = null;
    if (run === current) {
      $('ai-check').disabled = false;
      $('ai-chat-apply').disabled = false;
    }
  }
}

async function reviewCurrent(current) {
  const token = $('ai-token').value.trim();
  if (!current?.best || current.aiRequest) return;
  if (!token) {
    $('ai-status').textContent = 'Hãy nhập mã truy cập của Xưởng Tem.';
    $('ai-token').focus();
    return;
  }
  setReviewToken(token);
  await auditCurrent(current, token);
}

$('ai-check').addEventListener('click', () => reviewCurrent(run));

$('ai-chat-image').addEventListener('click', async () => {
  const current = run;
  if (!current?.best) return;
  const job = reviewJob(current);
  const button = $('ai-chat-image');
  const command = $('ai-chat-command');
  command.value = chatReviewPrompt(job.id);
  command.hidden = false;
  $('ai-chat-command-label').hidden = false;
  const copied = navigator.clipboard?.writeText(command.value).then(() => true, () => false) ?? Promise.resolve(false);
  button.disabled = true;
  try {
    const [original, vector] = await Promise.all([
      bitmapElement(current.originalUrl), bitmapElement(job.reviewUrl),
    ]);
    const png = await makeComparisonPng(original, vector, current.width, current.height);
    if (run !== current || current.best.url !== job.url) return;
    const url = URL.createObjectURL(png);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'xuongtem-doi-chieu.png';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const copiedCommand = await copied;
    if (run !== current) return;
    $('ai-stage').textContent = 'Chờ nhận xét ChatGPT. Hãy gửi ảnh và lệnh trong tab ChatGPT.';
    $('ai-chat-status').textContent = copiedCommand
      ? 'Đã tải ảnh đối chiếu và sao chép lệnh.'
      : 'Đã tải ảnh đối chiếu. Hãy sao chép lệnh từ ô bên dưới.';
  } catch {
    if (run === current) $('ai-chat-status').textContent = 'Không tạo được ảnh đối chiếu.';
  } finally {
    if (run === current) button.disabled = false;
  }
});

$('ai-chat-apply').addEventListener('click', async () => {
  const current = run;
  if (!current?.best || current.aiRequest) return;
  const message = $('ai-chat-status');
  try {
    const job = current.chatJob;
    const report = readChatReview($('ai-chat-result').value, job?.url === current.best.url ? job.id : null);
    message.textContent = 'Đang thử sửa và đối chiếu từng vùng…';
    await openReview(current, message, () => report);
  } catch (error) {
    message.textContent = error.message;
  }
});

function showTextAudit(rows) {
  $('text-audit').hidden = false;
  const list = $('text-audit-lines');
  list.replaceChildren();
  if (!rows) {
    $('text-audit-summary').textContent = 'Chưa chạy được OCR. Hãy kiểm tra chữ trực tiếp trong Preview nếu ảnh có chữ.';
    return;
  }
  const smoothRows = rows.filter(row => row.smoothed).length;
  const exactRows = rows.filter(row => row.pixelsMatch).length;
  const ocrRows = rows.filter(row => row.matched && !row.pixelsMatch && !row.smoothed).length;
  $('text-audit-summary').textContent = rows.length
    ? `${exactRows}/${rows.length} vùng chữ khớp từng pixel · ${smoothRows} vùng đã làm sạch nét · ${ocrRows} vùng khác trùng OCR.`
    : 'OCR chưa nhận diện được dòng chữ nào đủ rõ để đối chiếu.';
  for (const row of rows) {
    const item = document.createElement('li');
    item.textContent = row.smoothed ? `Nét đã làm sạch · ${row.original}`
      : row.pixelsMatch
      ? `Nét khớp ảnh gốc · OCR đọc: ${row.original}`
      : row.matched ? `OCR đọc trùng · ${row.original}`
      : `Cần kiểm tra · Gốc: ${row.original} · SVG: ${row.result || 'chưa đọc được'}`;
    list.appendChild(item);
  }
}

function fineDetailAreas(current) {
  const { width, height, best, detail } = current;
  if (width * height > 1800000) return [];
  const cells = [];
  const size = 8;
  for (let y = 0; y + size <= height; y += size) {
    for (let x = 0; x + size <= width; x += size) {
      let loss = 0;
      for (let row = y; row < y + size; row++) {
        for (let i = row * width + x; i < row * width + x + size; i++) {
          loss += Math.max(0, best.score.errors[i] - 5) * detail.weights[i];
        }
      }
      if (loss >= 2200) cells.push({ x, y, width: size, height: size, loss });
    }
  }
  return cells.sort((a, b) => b.loss - a.loss)
    .slice(0, Math.min(120, Math.floor(width * height * 0.06 / ((size + 4) ** 2))));
}

async function selectLightweight(current) {
  const best = current.best;
  const chosen = current.lightOptions.reduce((selected, option) => {
    if (option.bytes >= selected.bytes || option.global > best.score.global + 0.008
      || option.detail > best.score.detail + 0.015 || option.missingEdges > best.score.missingEdges + 0.025) return selected;
    return option;
  }, best);
  current.lightOptions = [];
  if (chosen === best) return;
  try {
    const candidate = await scoreSvg(current, chosen.svg);
    if (candidate) setBest(current, candidate);
  } catch {
    // Preserve the already validated export.
  }
}

async function complete(current) {
  if (!current.best) {
    finish(current, 'Không có bản SVG hiển thị được để so sánh.');
    return;
  }
  if (current.light) {
    showPhase(2, 'Đang chọn bản nhẹ dựa trên dung lượng và mức giữ nét…');
    await selectLightweight(current);
  } else {
    showPhase(2, 'Đang phục hồi các nét nhỏ sai lệch nhiều…');
  }
  const areas = current.light ? [] : fineDetailAreas(current);
  if (areas.length) {
    const previous = current.best;
    const sharper = restoreTextPaths(previous.svg, current.source, current.width, current.height, areas, 'net-manh-goc');
    if (sharper) await checkCandidate(current, sharper, previous.score.global);
  }
  if (run !== current || current.stopped) return;
  showPhase(2, 'Đang đọc và đối chiếu chữ tiếng Việt…');
  let timer;
  let expired = false;
  const active = () => run === current && !current.stopped && !expired;
  let rows = null;
  let polishBaseline;
  try {
    rows = await Promise.race([
      checkText(current.originalUrl, current.best.url, current.width, current.height, active, async bounds => {
        if (current.light) return null;
        const previous = current.best;
        const svg = restoreTextPaths(previous.svg, current.source, current.width, current.height, bounds);
        if (!svg) return null;
        showPhase(2, 'Đang giữ lại nét chữ từ ảnh gốc và kiểm tra lần hai…');
        await checkCandidate(current, svg, previous.score.global);
        return current.best !== previous ? current.best.url : null;
      }, async row => {
        if (current.light) return null;
        const previous = current.best;
        const svg = smoothTextPaths(previous.svg, current.source, current.width, current.height, row);
        if (!svg) return null;
        showPhase(2, 'Đang kiểm tra nét chữ thẳng, góc chữ và ký tự sau khi làm sạch…');
        const candidate = await scoreSvg(current, svg);
        if (!candidate) return null;
        current.checked++;
        polishBaseline ??= previous.score;
        // Smoothing deliberately changes raster antialiasing on letters. Bound
        // that change globally and require independent glyph and OCR checks.
        if (!active() || candidate.score.global > polishBaseline.global + 0.005
          || candidate.score.missingEdges > polishBaseline.missingEdges + 0.012) {
          URL.revokeObjectURL(candidate.url);
          return null;
        }
        return { url: candidate.url,
          accept: () => setBest(current, candidate), discard: () => URL.revokeObjectURL(candidate.url) };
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
  if (current.baidu) {
    showPhase(2, 'Đang so sánh bản đã sửa với kết quả So khớp pixel…');
    rows = await chooseBaidu(current, rows);
  }
  if (run !== current || current.stopped) return;
  showTextAudit(rows);
  current.textRows = rows;
  if (current.light) {
    finish(current, `Đã chọn SVG nhẹ trong ${current.checked} bản đã đối chiếu.`, true);
    return;
  }
  const cells = current.cells ? ` Đã đối chiếu ${current.cells} ô.` : '';
  if (baiduWorkflow) {
    finish(current, `Đã kiểm tra các bản sửa từ cùng một SVG Baidu. Sai lệch ${percent.format(current.baiduDraftScore)} → ${percent.format(current.best.score.global)}.`, true);
    return;
  }
  const grid = current.best.svg.includes('id="luoi-svg"') ? ' Bản được chọn dựng theo lưới.' : '';
  if (current.baidu || current.baiduError) {
    const result = current.baidu
      ? `${current.baiduVerdict || 'Giữ bản đối chiếu Pixel vì các bản Baidu còn sai lệch lớn hơn'}. Sai lệch toàn ảnh ${percent.format(current.baidu.score.global)} → ${percent.format(current.best.score.global)}.`
      : `SVG Baidu chưa đối chiếu được: ${current.baiduError} Đã giữ kết quả So khớp pixel.`;
    finish(current, result, true);
    return;
  }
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
          if (current.baiduFile && !baiduWorkflow) await inspectBaidu(current);
          if (run !== current || current.stopped) return;
          if (data.canRefine && current.best) {
            showPhase(2, 'Đang đối chiếu từng ô và sửa các vùng lệch…');
            current.worker.postMessage({
              type: 'refine', svg: current.best.svg, baiduOnly: baiduWorkflow,
              errors: current.best.score.errors, weights: current.detail.weights,
              baidu: current.baidu && {
                svg: current.baidu.svg, errors: current.baidu.score.errors, weights: current.detail.weights,
              },
            });
          } else {
            await complete(current);
          }
          break;
        case 'refinement': {
          current.cells = data.cells;
          current.baiduSvgs = data.baiduSvgs ?? [];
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

async function load(file, baiduFile = null) {
  if (!file || (baiduWorkflow && !baiduFile)) return;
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
  const light = !baiduWorkflow && traceMode.value === 'light';
  const current = {
    light, lightOptions: [],
    originalUrl: URL.createObjectURL(file),
    file, baiduFile: light ? null : baiduFile, baiduSvgs: [],
    name: file.name.replace(/\.[^.]+$/, '') + (light ? '-nhe.svg' : baiduWorkflow ? '-baidu.svg' : '.svg'),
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
    $('baidu-picker').hidden = light || baiduWorkflow;
    if (baiduWorkflow) {
      if (baiduFile.size > 8 * 1024 * 1024) throw new Error('Tệp SVG vượt 8 MB.');
      current.tiles = 1;
      showPhase(2, 'Đang đọc đúng bản Baidu vừa vẽ…');
      const svg = normalizeBaidu(await baiduFile.text(), width, height);
      if (run !== current || current.stopped) return;
      const candidate = await scoreSvg(current, svg);
      if (!candidate) return;
      current.baiduDraftScore = candidate.score.global;
      current.checked = 1;
      setBest(current, candidate);
    }
    current.worker = new Worker(new URL('./trace-worker.js', import.meta.url));
    monitor(current);
    stop.hidden = false;
    const pixels = current.source.slice().buffer;
    current.worker.postMessage({ width, height, pixels, light, baiduOnly: baiduWorkflow }, [pixels]);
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
traceMode.addEventListener('change', () => {
  if (run?.file) load(run.file, run.baiduFile);
});
baiduInput.addEventListener('change', () => {
  const [svg] = baiduInput.files;
  baiduInput.value = '';
  if (svg && run?.file) load(run.file, svg);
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

if (baiduWorkflow) {
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== location.origin || event.data?.type !== 'xuongtem:finish-baidu') return;
    const { original, svg } = event.data;
    if (!(original instanceof Blob) || !(svg instanceof Blob)) return;
    load(new File([original], original.name ?? 'anh-goc', { type: original.type }), svg);
  });
  window.parent.postMessage({ type: 'xuongtem:finish-ready' }, location.origin);
}
