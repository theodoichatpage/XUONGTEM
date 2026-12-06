import { restoreTextPaths } from './ocr.js';

export async function reviewAvailable() {
  try {
    const response = await fetch('/api/ai-review', { cache: 'no-store' });
    return response.ok && (await response.json()).available === true;
  } catch {
    return false;
  }
}

function previewPng(image, width, height) {
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 1024 / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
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
  if (!response.ok) throw new Error(result.error ?? 'Không thể đánh giá bản SVG này.');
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
