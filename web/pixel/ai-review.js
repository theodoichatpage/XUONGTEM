import { restoreTextPaths } from './ocr.js';

export async function reviewAvailable() {
  try {
    const response = await fetch('/api/ai-review', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    return response.ok && (await response.json()).available === true;
  } catch {
    return false;
  }
}

function previewPng(image, width, height) {
  const canvas = document.createElement('canvas');
  let scale = Math.min(1, 1024 / Math.max(width, height));
  let data;
  do {
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    data = canvas.toDataURL('image/png');
    scale *= 0.85;
  } while (data.length > 1_800_000 && scale * Math.max(width, height) > 400);
  return data;
}

export async function requestReview(original, vector, width, height, token, signal) {
  const response = await fetch('/api/ai-review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({
      original: previewPng(original, width, height), vector: previewPng(vector, width, height),
    }),
    signal,
  });
  if (response.status === 413) throw new Error('Hai ảnh vượt giới hạn dung lượng đánh giá.');
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error ?? 'Không thể đánh giá bản SVG này.');
    error.status = response.status;
    throw error;
  }
  return result;
}

export function regionBounds(region, width, height) {
  const x = Math.floor(region.left * width / 1000);
  const y = Math.floor(region.top * height / 1000);
  return {
    x, y,
    width: Math.ceil(region.right * width / 1000) - x,
    height: Math.ceil(region.bottom * height / 1000) - y,
  };
}

function retraceRegion(svg, source, width, bounds) {
  const { x, y, width: w, height: h } = bounds;
  const patch = new ImageData(w, h);
  for (let row = 0; row < h; row++) {
    const start = ((y + row) * width + x) * 4;
    const span = source.subarray(start, start + w * 4);
    for (let i = 3; i < span.length; i += 4) {
      if (span[i] !== 255) return null;
    }
    patch.data.set(span, row * w * 4);
  }
  const traced = self.ImageTracer.imagedataToSVG(patch, {
    colorsampling: 2, numberofcolors: 30, colorquantcycles: 4,
    ltres: 0.33, qtres: 0.3, pathomit: 4, roundcoords: 1, strokewidth: 0.62,
  });
  const paths = traced.slice(traced.indexOf('>') + 1, traced.lastIndexOf('</svg>'));
  if (!paths.includes('<path ')) return null;
  return svg.replace(/<\/svg>\s*$/, `<svg class="ai-sua-duong-net" x="${x}" y="${y}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" overflow="hidden">${paths}</svg></svg>`);
}

export function repairReviewedRegion(svg, source, width, height, region, bounds, index) {
  const area = bounds.width * bounds.height;
  if (bounds.width < 3 || bounds.height < 3 || area > Math.min(40000, width * height * 0.2)) return null;
  if (region.kind === 'chu') {
    return restoreTextPaths(svg, source, width, height, [bounds], 'net-chu-ai-' + index);
  }
  return region.kind === 'duong-net' ? retraceRegion(svg, source, width, bounds) : null;
}

export function regionalError(errors, width, bounds) {
  let total = 0;
  for (let y = bounds.y; y < bounds.y + bounds.height; y++) {
    for (let x = bounds.x; x < bounds.x + bounds.width; x++) total += errors[y * width + x];
  }
  return total / (255 * bounds.width * bounds.height);
}

export function chatReviewPrompt(job) {
  return `Mã đối chiếu: ${job}
Ảnh đính kèm có hai nửa: bên trái là ẢNH GỐC, bên phải là BẢN SVG. So sánh hai ảnh và chọn tối đa 5 vùng cần sửa nhất. Viết tiếng Việt.
Chỉ chọn sai lệch có thể quan sát được. Ưu tiên chữ và dấu tiếng Việt, răng tem, ngón tay, cổ tay và nét mặt bị mất. Với mỗi vùng, lấy tọa độ trên riêng phần ảnh gốc bên trái, bỏ qua nhãn. Chuẩn hóa góc trên trái (0,0) và góc dưới phải (1000,1000). Khoanh gọn vùng sai.
Phân loại: "chu" cho vùng chữ, "duong-net" cho vùng có thể dò lại từ ảnh gốc, "can-xem" khi chưa chắc. expectedText là chữ đọc chắc chắn từ ảnh gốc, nếu chưa chắc thì để rỗng.
Chỉ trả một khối JSON theo mẫu. Giữ nguyên mã đối chiếu. Không đính kèm ảnh hay mã SVG.
{"job":"${job}","summary":"Nhận xét ngắn","regions":[{"kind":"chu","issue":"Mô tả lỗi","expectedText":"","left":100,"top":100,"right":200,"bottom":200}]}`;
}

export function readChatReview(text, job) {
  if (!job) throw Error('Hãy tạo gói đối chiếu cho bản SVG đang xem trước.');
  if (text.length > 16000) throw Error('Kết quả sao chép quá dài.');
  const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  let value;
  try {
    value = JSON.parse(fenced ? fenced[1] : text);
  } catch {
    throw Error('Hãy sao chép khối JSON do ChatGPT trả về.');
  }
  if (value?.job !== job) throw Error('Mã đối chiếu khác bản SVG đang xem. Hãy lấy kết quả của đúng lượt.');
  if (typeof value.summary !== 'string' || value.summary.length > 1250 || !Array.isArray(value.regions)
    || value.regions.length > 5) throw Error('Kết quả cần nhận xét và tối đa 5 vùng.');
  for (const region of value.regions) {
    if (!region || !['chu', 'duong-net', 'can-xem'].includes(region.kind)
      || typeof region.issue !== 'string' || region.issue.length > 450
      || typeof region.expectedText !== 'string' || region.expectedText.length > 160) {
      throw Error('Một vùng thiếu loại vùng hoặc nội dung nhận xét.');
    }
    const { left, top, right, bottom } = region;
    if (![left, top, right, bottom].every(v => Number.isInteger(v) && v >= 0 && v <= 1000)
      || left >= right || top >= bottom) throw Error('Tọa độ vùng phải nằm trong khoảng 0–1000.');
  }
  return value;
}

export function makeComparisonPng(original, vector, width, height) {
  const scale = Math.min(2, 1400 / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const margin = 18;
  const top = 42;
  const canvas = document.createElement('canvas');
  canvas.width = w * 2 + margin;
  canvas.height = top + h;
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#152334';
  context.font = '600 18px system-ui';
  context.fillText('ẢNH GỐC', 5, 28);
  context.fillText('BẢN SVG', w + margin + 5, 28);
  context.drawImage(original, 0, top, w, h);
  context.drawImage(vector, w + margin, top, w, h);
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(Error('Không tạo được ảnh đối chiếu.'));
  }, 'image/png'));
}
