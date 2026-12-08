import { checkText } from '/pixel/ocr.js';
import { reviewAvailable, requestReview } from '/pixel/ai-review.js';
import { reviewToken, setReviewToken, reviewDecision, reviewDownloadLabel } from '/review-gate.js';

const fileInput = document.querySelector('#file');
const generate = document.querySelector('#generate');
const original = document.querySelector('#original');
const output = document.querySelector('#output');
const download = document.querySelector('#download');
const status = document.querySelector('#status');
const cpuAccess = document.querySelector('#cpu-access');
const cpuKey = document.querySelector('#cpu-key');
const reviewStatus = document.querySelector('#review-status');
const findings = document.querySelector('#review-findings');
const aiAccess = document.querySelector('#ai-access');
const aiToken = document.querySelector('#ai-token');
const progress = {
  loading: 'Đang nạp mô hình SuperSVG trên CPU…',
  drawing: 'Đang phân vùng ảnh và dựng các nét chính…',
  refining: 'Đang bổ sung đường vector cho từng vùng…',
  optimizing: 'Đang đối chiếu pixel và tinh chỉnh các đường vector…',
};
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let inputUrl;
let outputUrl;
const sessionKey = 'xuongtem-cpu-access';
let accessKey = '';
try {
  accessKey = sessionStorage.getItem(sessionKey) || '';
} catch {
  // The current page can still authenticate when session storage is blocked.
}
let reviewGeneration = 0;
let controller;

async function request(path, options) {
  const response = await fetch(path, {
    ...options, signal: AbortSignal.timeout(60_000),
    headers: { ...options?.headers, ...(accessKey && { Authorization: 'Bearer ' + accessKey }) },
  });
  if (response.status === 401) {
    accessKey = cpuKey.value = '';
    try { sessionStorage.removeItem(sessionKey); } catch {}
    cpuAccess.hidden = false;
    cpuKey.focus();
    throw new Error('Nhập mã truy cập Xưởng Tem rồi chọn Tạo SVG.');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new Error(data?.error || 'Máy dựng SVG chưa phản hồi (HTTP ' + response.status + ').');
  }
  if (accessKey && !cpuAccess.hidden) {
    try { sessionStorage.setItem(sessionKey, accessKey); } catch {}
    cpuAccess.hidden = true;
    cpuKey.value = '';
  }
  return data;
}

function clearResult() {
  reviewGeneration++;
  controller?.abort();
  findings.replaceChildren();
  aiAccess.hidden = true;
  reviewStatus.textContent = 'Chờ bản SVG để so với ảnh gốc.';
  if (outputUrl) URL.revokeObjectURL(outputUrl);
  output.removeAttribute('src');
  download.removeAttribute('href');
  output.hidden = download.hidden = true;
}

fileInput.addEventListener('change', () => {
  const file = fileInput.files[0];
  if (inputUrl) URL.revokeObjectURL(inputUrl);
  clearResult();
  original.hidden = generate.disabled = !file;
  if (file) original.src = inputUrl = URL.createObjectURL(file);
  status.textContent = file ? 'Ảnh đã sẵn sàng.' : 'Chọn ảnh để tạo SVG.';
});

generate.addEventListener('click', async () => {
  const file = fileInput.files[0];
  if (!file || generate.disabled) return;
  accessKey = cpuKey.value.trim() || accessKey;
  generate.disabled = fileInput.disabled = true;
  clearResult();
  status.textContent = progress.loading;
  try {
    const { id } = await request('/api/supersvg', {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    });
    const deadline = Date.now() + 310_000;
    while (Date.now() < deadline) {
      await delay(2000);
      const { phase, svg } = await request('/api/supersvg?job=' + encodeURIComponent(id));
      if (phase === 'ready') {
        outputUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        output.src = outputUrl;
        download.download = file.name.replace(/\.[^.]+$/, '') + '.svg';
        output.hidden = false;
        status.textContent = 'Đã tạo bản SVG.';
        await auditResult();
        return;
      }
      if (!progress[phase]) throw new Error('SuperSVG dừng trước khi xuất SVG.');
      status.textContent = progress[phase];
    }
    throw new Error('Lượt dựng SVG đã hết thời gian xử lý.');
  } catch (error) {
    status.textContent = error.message;
  } finally {
    generate.disabled = fileInput.disabled = false;
  }
});


function addFinding(text) {
  const item = document.createElement('li');
  item.textContent = text;
  findings.append(item);
}

async function alignedVector() {
  await Promise.all([original.decode(), output.decode()]);
  // Match the 1600px cap and the centered padding used by the CPU worker.
  const limit = Math.min(1, 1600 / Math.max(original.naturalWidth, original.naturalHeight));
  const width = Math.max(1, Math.round(original.naturalWidth * limit));
  const height = Math.max(1, Math.round(original.naturalHeight * limit));
  const side = Math.max(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = 'white';
  context.fillRect(0, 0, width, height);
  const scale = output.naturalWidth / side;
  context.drawImage(output, Math.floor((side - width) / 2) * scale, Math.floor((side - height) / 2) * scale,
    width * scale, height * scale, 0, 0, width, height);
  const blob = await new Promise(resolve => canvas.toBlob(resolve));
  if (!blob) throw new Error('Không render được ảnh đối chiếu.');
  const url = URL.createObjectURL(blob);
  const vector = new Image();
  vector.src = url;
  try {
    await vector.decode();
    return { vector, url, width, height };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

async function auditResult() {
  const job = ++reviewGeneration;
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  const active = () => job === reviewGeneration && !signal.aborted;
  const button = aiAccess.querySelector('button');
  button.disabled = true;
  findings.replaceChildren();
  reviewStatus.textContent = 'Đang đọc chữ và so ảnh gốc với bản render SVG…';
  let rows = null;
  let report;
  let connected = false;
  let failure;
  let alignedUrl;
  try {
    const { vector, url, width, height } = await alignedVector();
    alignedUrl = url;
    let timer;
    let expired = false;
    const token = reviewToken();
    const ocr = Promise.race([
      checkText(inputUrl, vector.src, width, height, () => active() && !expired).catch(() => null),
      new Promise(resolve => { timer = setTimeout(() => { expired = true; resolve(null); }, 40000); }),
    ]).finally(() => clearTimeout(timer));
    const visual = reviewAvailable().then(async available => {
      connected = available;
      if (available && token && active()) {
        try {
          return await requestReview(original, vector, width, height, token, signal);
        } catch (error) {
          if (error.status === 401) setReviewToken('');
          failure = error.message;
        }
      }
    });
    [rows, report] = await Promise.all([ocr, visual]);
  } catch (error) {
    failure = error.message;
  } finally {
    if (alignedUrl) URL.revokeObjectURL(alignedUrl);
    if (active()) {
      button.disabled = false;
      aiAccess.hidden = !connected || !!report;
      const decision = reviewDecision(rows, report);
      reviewStatus.textContent = decision === 'passed' ? 'SVG đã qua kiểm tra AI và OCR.'
        : decision === 'needs-review' ? 'SVG cần sửa trước khi dùng.' : 'Bản nháp · Chưa đủ căn cứ để xác nhận.';
      for (const row of rows?.filter(row => !row.matched) ?? []) {
        addFinding('Chữ gốc: ' + row.original + ' · SVG: ' + (row.result || 'chưa đọc được'));
      }
      if (!rows) addFinding('Chưa chạy được OCR tiếng Việt.');
      else if (!rows.length) addFinding('OCR chưa nhận diện được dòng chữ đủ rõ.');
      else if (rows.every(row => row.matched)) addFinding('OCR đọc trùng các dòng đã nhận diện.');
      if (report) {
        addFinding(report.summary);
        for (const region of report.regions) addFinding(region.issue);
      } else {
        addFinding(failure || (connected ? 'Bật kết nối AI để kiểm tra cả hình, viền và màu.'
          : 'Chưa kết nối AI kiểm tra hình trên bản web này.'));
      }
      download.href = outputUrl;
      download.textContent = reviewDownloadLabel(decision);
      download.hidden = false;
    }
  }
}

aiAccess.addEventListener('submit', event => {
  event.preventDefault();
  setReviewToken(aiToken.value.trim());
  aiToken.value = '';
  if (outputUrl) {
    download.hidden = true;
    void auditResult();
  }
});
