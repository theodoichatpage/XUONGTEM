/* global ImageTracer */
importScripts('./imagetracer_v1.2.6.js');

const standardPixelBudget = 460000;
const finePreset = { colors: 64, tolerance: 0.18, omit: 5, width: 0.54, pixelBudget: 920000, rareColors: true };
const shadePreset = { colors: 82, tolerance: 0.22, omit: 7, width: 0.55, pixelBudget: 920000, blur: 1 };
const underpaintPreset = { colors: 11, tolerance: 0.72, omit: 7, width: 0.68 };
const presets = [
  { colors: 20, tolerance: 0.95, omit: 22, width: 0.52 },
  { colors: 32, tolerance: 0.55, omit: 12, width: 0.55 },
  { colors: 44, tolerance: 0.30, omit: 8, width: 0.54 },
];

function bands(occupied, minimumGap) {
  const spans = [];
  let first = -1;
  let last = -1;
  for (let index = 0; index < occupied.length; index++) {
    if (!occupied[index]) continue;
    if (first === -1 || index - last > minimumGap) {
      if (first !== -1) spans.push([Math.max(0, first - 2), Math.min(occupied.length, last + 3)]);
      first = index;
    }
    last = index;
  }
  if (first !== -1) spans.push([Math.max(0, first - 2), Math.min(occupied.length, last + 3)]);
  return spans;
}

function findTiles(image) {
  const { data, width, height } = image;
  const columns = new Uint8Array(width);
  const rows = new Uint8Array(height);
  let visible = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] < 72) continue;
      visible++;
      columns[x] = 1;
      rows[y] = 1;
    }
  }
  const whole = [{ x: 0, y: 0, width, height }];
  if (!visible || visible > width * height * 0.92) return whole;
  const xs = bands(columns, Math.max(5, Math.ceil(width * 0.008)));
  const ys = bands(rows, Math.max(5, Math.ceil(height * 0.008)));
  if (xs.length * ys.length < 2 || xs.length * ys.length > 48) return whole;

  const tiles = [];
  for (const [y, bottom] of ys) {
    for (const [x, right] of xs) {
      let count = 0;
      for (let row = y; row < bottom; row++) {
        for (let col = x; col < right; col++) {
          if (data[(row * width + col) * 4 + 3] >= 72) count++;
        }
      }
      if (count) tiles.push({ x, y, width: right - x, height: bottom - y });
    }
  }
  return tiles.length > 1 ? tiles : whole;
}

function makePatch(image, tile, pixelBudget) {
  const source = new OffscreenCanvas(tile.width, tile.height);
  const context = source.getContext('2d', { willReadFrequently: true });
  context.putImageData(image, -tile.x, -tile.y);
  const factor = Math.min(1, Math.sqrt(pixelBudget / (tile.width * tile.height)));
  if (factor === 1) return context.getImageData(0, 0, tile.width, tile.height);
  const reduced = new OffscreenCanvas(Math.max(1, Math.round(tile.width * factor)),
    Math.max(1, Math.round(tile.height * factor)));
  const scaled = reduced.getContext('2d', { willReadFrequently: true });
  scaled.imageSmoothingQuality = 'high';
  scaled.drawImage(source, 0, 0, reduced.width, reduced.height);
  return scaled.getImageData(0, 0, reduced.width, reduced.height);
}

// Weighted deterministic color seeds favor both common tones and distinct edges.
function paletteFor(data, size, rareColors = false) {
  const bins = new Map();
  const stride = data.length > 360000 ? 8 : 4;
  let hasTransparency = false;
  for (let i = 0; i < data.length; i += stride) {
    const a = data[i + 3];
    if (a < 14) {
      hasTransparency = true;
      continue;
    }
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const key = ((r >> 3) << 12) + ((g >> 3) << 7) + ((b >> 3) << 2) + (a >> 6);
    let entry = bins.get(key);
    if (!entry) {
      entry = { r: 0, g: 0, b: 0, a: 0, count: 0, nearest: Infinity };
      bins.set(key, entry);
    }
    entry.r += r;
    entry.g += g;
    entry.b += b;
    entry.a += a;
    entry.count++;
  }
  const colors = [...bins.values()];
  for (const color of colors) {
    for (const channel of ['r', 'g', 'b', 'a']) {
      color[channel] = Math.round(color[channel] / color.count);
    }
    color.weight = Math.pow(color.count, rareColors ? 0.32 : 0.5);
  }
  colors.sort((a, b) => b.count - a.count);
  const chosen = hasTransparency ? [{ r: 0, g: 0, b: 0, a: 0 }] : [];
  while (colors.length && chosen.length < size) {
    let best = 0;
    let bestScore = -1;
    for (let i = 0; i < colors.length; i++) {
      const color = colors[i];
      const previous = chosen.at(-1);
      if (previous) {
        const delta = Math.abs(color.r - previous.r) + Math.abs(color.g - previous.g)
          + Math.abs(color.b - previous.b) + Math.abs(color.a - previous.a);
        color.nearest = Math.min(color.nearest, delta);
      }
      const score = (previous ? color.nearest : 1) * color.weight;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
    const [{ r, g, b, a }] = colors.splice(best, 1);
    chosen.push({ r, g, b, a });
  }
  return chosen.length ? chosen : [{ r: 0, g: 0, b: 0, a: 0 }];
}

function preparePatch(patch) {
  const { data } = patch;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 14) data.fill(0, i, i + 4);
  }
  return patch;
}

function compactPaths(svg) {
  // The tracer emits consecutive paths in palette order. Combine those
  // with identical paint without reordering layers.
  const result = [];
  let paint;
  let segments = [];
  function flush() {
    if (segments.length) result.push(`<path ${paint}d="${segments.join('')}"/>`);
    segments = [];
  }
  for (const [, style, path] of svg.matchAll(/<path ([^>]+?)d="([^"]+)"[^>]*\/>/g)) {
    if (style.includes('opacity="0"')) continue;
    if (style !== paint) {
      flush();
      paint = style;
    }
    segments.push(path.replace(/\s*([MLQZ])\s*/g, '$1').trim());
  }
  flush();
  return result.join('');
}

function tracePatch(patch, { colors, tolerance, omit, width, rareColors, blur = 0 }) {
  const svg = ImageTracer.imagedataToSVG(patch, {
    pal: paletteFor(patch.data, colors, rareColors),
    colorquantcycles: 4,
    mincolorratio: 0,
    layering: 0,
    ltres: tolerance,
    qtres: tolerance,
    pathomit: omit,
    roundcoords: 1,
    strokewidth: width,
    blurradius: blur,
    blurdelta: 18,
  });
  return compactPaths(svg);
}

function vectorGroup(tile, patch, paths, index) {
  const scaleX = Number((tile.width / patch.width).toFixed(7));
  const scaleY = Number((tile.height / patch.height).toFixed(7));
  return `<g id="vung-${index + 1}" transform="translate(${tile.x} ${tile.y}) scale(${scaleX} ${scaleY})">${paths}</g>`;
}

function shadeCorrections(image, { svg, errors, weights }) {
  const { data, width, height } = image;
  const repair = { colors: 48, tolerance: 0.24, omit: 6, width: 0.42, rareColors: true };
  const variants = [];
  for (const threshold of [5, 10]) {
    const marked = new Uint8Array(errors.length);
    for (let i = 0; i < errors.length; i++) {
      if (data[i * 4 + 3] >= 249 && weights[i] >= 34 && errors[i] >= threshold) marked[i] = 1;
    }
    let left = width, right = -1, top = height, bottom = -1;
    const mask = new Uint8Array(errors.length);
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1, i = y * width + 1; x < width - 1; x++, i++) {
        if (data[i * 4 + 3] < 249) continue;
        const adjacent = marked[i - 1] + marked[i + 1] + marked[i - width] + marked[i + width];
        if ((marked[i] && adjacent >= 2) || adjacent === 4) {
          left = Math.min(left, x);
          right = Math.max(right, x);
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
          mask[i] = 1;
        }
      }
    }
    if (right - left < 2 || bottom - top < 2) continue;
    const w = right - left + 3, h = bottom - top + 3;
    const patch = new ImageData(w, h);
    for (let y = top; y <= bottom; y++) {
      for (let x = left, i = y * width + left; x <= right; x++, i++) {
        if (!mask[i]) continue;
        const destination = ((y - top + 1) * w + x - left + 1) * 4;
        for (let c = 0; c < 4; c++) patch.data[destination + c] = data[i * 4 + c];
      }
    }
    const paths = tracePatch(patch, repair);
    if (paths) {
      const layer = `<g id="hieu-chinh-mau-bong" transform="translate(${left - 1} ${top - 1})">${paths}</g>`;
      variants.push(svg.replace(/<\/svg>\s*$/, layer + '\n</svg>\n'));
    }
  }
  return variants;
}

let refinementImage;

self.onmessage = ({ data: request }) => {
  if (request.type === 'refine') {
    let svgs = [];
    try {
      if (refinementImage) svgs = shadeCorrections(refinementImage, request);
    } catch {
      svgs = [];
    } finally {
      refinementImage = null;
      self.postMessage({ type: 'refinement', svgs });
    }
    return;
  }
  const { width, height, pixels } = request;
  try {
    const image = new ImageData(new Uint8ClampedArray(pixels), width, height);
    const tiles = findTiles(image);
    const choices = tiles.length === 1 ? [...presets, finePreset, shadePreset] : presets;
    self.postMessage({ type: 'start', tiles: tiles.length, candidates: choices.length });

    const patches = tiles.map(tile => preparePatch(makePatch(image, tile, standardPixelBudget)));
    // Coarse paint below the detail layer fills seams between adjacent colors.
    const underpaint = patches.map(patch => tracePatch(patch, underpaintPreset));
    let larger;
    for (const [index, preset] of choices.entries()) {
      const groups = tiles.map((tile, n) => {
        const standard = patches[n];
        const needsMorePixels = preset.pixelBudget &&
          (standard.width !== tile.width || standard.height !== tile.height);
        if (needsMorePixels && !larger) {
          const patch = preparePatch(makePatch(image, tile, preset.pixelBudget));
          larger = { patch, base: tracePatch(patch, underpaintPreset) };
        }
        const { patch, base } = needsMorePixels ? larger : { patch: standard, base: underpaint[n] };
        return vectorGroup(tile, patch, base + tracePatch(patch, preset), n);
      });
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" overflow="hidden">\n`
        + groups.join('\n') + '\n</svg>\n';
      self.postMessage({ type: 'candidate', index: index + 1, svg });
    }
    const canRefine = tiles.length === 1 && width * height <= 1800000;
    refinementImage = canRefine ? image : null;
    self.postMessage({ type: 'done', canRefine });
  } catch {
    self.postMessage({ type: 'error', message: 'Không thể vector hóa ảnh này.' });
  }
};
