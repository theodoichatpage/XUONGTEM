import { reviewDownloadLabel } from '/review-gate.js';
const baiduOrigin = 'https://pavilion-jackson-pull-formats.trycloudflare.com';
const baidu = document.getElementById('baidu');
const finish = document.getElementById('finish');
const manual = document.getElementById('manual-handoff');
const status = document.getElementById('handoff-status');
const back = document.getElementById('return-to-baidu');
const download = document.getElementById('handoff-download');
let latest;

function finishBaidu(original, svg) {
  if (!(original instanceof Blob) || !(svg instanceof Blob) || original.size > 32 * 1024 * 1024
    || svg.size > 8 * 1024 * 1024 || !original.type.startsWith('image/')) {
    status.textContent = 'Không nhận được ảnh gốc và SVG Baidu hợp lệ.';
    return;
  }
  latest = { type: 'xuongtem:finish-baidu', original, svg };
  baidu.hidden = true;
  download.hidden = true;
  finish.hidden = false;
  manual.hidden = true;
  back.hidden = false;
  finish.src = '/pixel/?workflow=baidu';
  status.textContent = 'Đã nhận SVG Baidu. Đang đối chiếu với ảnh gốc.';
}

back.addEventListener('click', () => {
  latest = null;
  finish.hidden = true;
  download.hidden = true;
  download.removeAttribute('href');
  finish.removeAttribute('src');
  back.hidden = true;
  baidu.hidden = false;
  manual.hidden = false;
  status.textContent = '';
});

document.getElementById('handoff-submit').addEventListener('click', () => {
  const [original] = document.getElementById('handoff-original').files;
  const [svg] = document.getElementById('handoff-svg').files;
  if (!original || !svg) {
    status.textContent = 'Chọn ảnh gốc và tệp SVG đã tải từ Baidu.';
    return;
  }
  finishBaidu(original, svg);
});

window.addEventListener('message', event => {
  const { data, origin, source } = event;
  if (source === finish.contentWindow && origin === location.origin && latest) {
    if (data?.type === 'xuongtem:finish-ready') source.postMessage(latest, location.origin);
    if (data?.type === 'xuongtem:finish-download' && typeof data.href === 'string'
      && data.href.startsWith('blob:' + location.origin + '/') && typeof data.name === 'string') {
      download.href = data.href;
      download.download = data.name;
      download.textContent = reviewDownloadLabel(data.decision);
      download.hidden = false;
    }
    if (data?.type === 'xuongtem:finish-state') {
      status.textContent = data.completed ? 'Đã so pixel và chữ. Xem trạng thái kiểm tra AI trong kết quả.' : 'Quá trình đối chiếu đã dừng.';
    }
    return;
  }
  if (origin !== baiduOrigin || !source || source.top !== window || baidu.hidden) return;
  if (data?.type === 'xuongtem:baidu-progress') {
    if (data.phase === 'waiting') status.textContent = 'Đang chờ máy chủ Baidu bắt đầu vẽ.';
    if (data.phase === 'drawing') status.textContent = 'Baidu đang vẽ SVG.';
  }
  if (data?.type === 'xuongtem:baidu-failed') {
    status.textContent = data.httpCode === 524
      ? 'Máy chủ Baidu hết thời gian phản hồi (HTTP 524). Chưa có SVG để đối chiếu.'
      : 'Baidu dừng trước khi trả SVG hoàn chỉnh. Xem lỗi trong khung Baidu.';
  }
  if (data?.type === 'xuongtem:baidu-ready') finishBaidu(data.original, data.svg);
  if (data?.type === 'xuongtem:baidu-read-failed') {
    status.textContent = 'Chưa chuyển được SVG Baidu. Có thể nhập bản nháp đã tải.';
  }
});
