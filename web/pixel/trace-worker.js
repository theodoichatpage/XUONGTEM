/* global ImageTracer */
importScripts('./imagetracer_v1.2.6.js');

const standardPixelBudget = 460000;
const finePreset = { colors: 64, tolerance: 0.18, omit: 5, width: 0.54, pixelBudget: 920000, rareColors: true };
const shadePreset = { colors: 82, tolerance: 0.22, omit: 7, width: 0.55, pixelBudget: 920000, blur: 1 };
const contourPreset = { colors: 72, tolerance: 0.13, omit: 2, width: 0.44, pixelBudget: 920000, rareColors: true };
const underpaintPreset = { colors: 11, tolerance: 0.72, omit: 7, width: 0.68 };
const presets = [
  { colors: 20, tolerance: 0.95, omit: 22, width: 0.52 },
  { colors: 32, tolerance: 0.55, omit: 12, width: 0.55 },
  { colors: 44, tolerance: 0.30, omit: 8, width: 0.54 },
];

const lightPresets = [
  { colors: 10, tolerance: 2.2, omit: 14, width: 0.65, blur: 1 },
  { colors: 16, tolerance: 1.45, omit: 10, width: 0.65, blur: 1 },
  { colors: 24, tolerance: 0.85, omit: 7, width: 0.6, rareColors: true },
  { colors: 36, tolerance: 0.55, omit: 4, width: 0.6, rareColors: true },
];
const lightPixelBudget = 250000;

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

function correctionLayer(image, { errors, weights }, area, options) {
  const { data, width, height } = image;
  const { x, y, right, bottom } = area;
  const patchWidth = right - x, patchHeight = bottom - y;
  if (patchWidth < 3 || patchHeight < 3) return '';
  const marked = new Uint8Array(patchWidth * patchHeight);
  for (let row = 0; row < patchHeight; row++) {
    for (let col = 0; col < patchWidth; col++) {
      const i = (row + y) * width + col + x;
      if (data[i * 4 + 3] >= 249 && weights[i] >= options.weight && errors[i] >= options.threshold) {
        marked[row * patchWidth + col] = 1;
      }
    }
  }

  const patch = new ImageData(patchWidth, patchHeight);
  let count = 0;
  // Keep connected source detail, including small accents, inside the padded area.
  for (let row = 1; row < patchHeight - 1; row++) {
    for (let col = 1; col < patchWidth - 1; col++) {
      const j = row * patchWidth + col;
      const i = (row + y) * width + col + x;
      if (data[i * 4 + 3] < 249) continue;
      const neighbors = marked[j - 1] + marked[j + 1] + marked[j - patchWidth] + marked[j + patchWidth];
      if ((marked[j] && neighbors >= options.neighbors) || neighbors === 4) {
        for (let c = 0; c < 4; c++) patch.data[j * 4 + c] = data[i * 4 + c];
        count++;
      }
    }
  }
  if (count < 5) return '';
  const paths = tracePatch(patch, options);
  return paths ? `<g transform="translate(${x} ${y})">${paths}</g>` : '';
}

function gridStep(width, height) {
  return Math.max(28, Math.ceil(Math.max(width, height) / 8));
}

function measureCells(width, height, errors, weights, limit = 8) {
  const step = gridStep(width, height);
  const cells = [];
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const right = Math.min(width, x + step), bottom = Math.min(height, y + step);
      let severity = 0;
      for (let row = y; row < bottom; row++) {
        for (let i = row * width + x; i < row * width + right; i++) {
          if (errors[i] >= 5 && weights[i] >= 24) {
            severity += (errors[i] - 4) * (1 + weights[i] / 128);
          }
        }
      }
      cells.push({ x, y, right, bottom, severity });
    }
  }
  const margin = Math.max(5, Math.round(step / 7));
  const priority = cells.filter(cell => cell.severity >= 45)
    .sort((a, b) => b.severity - a.severity).slice(0, limit)
    .map(cell => ({
      x: Math.max(0, cell.x - margin), y: Math.max(0, cell.y - margin),
      right: Math.min(width, cell.right + margin),
      bottom: Math.min(height, cell.bottom + margin),
    }));
  return { count: cells.length, priority };
}

function shadeCorrections(image, request) {
  const { width, height } = image;
  const { svg, errors, weights } = request;
  const repair = { colors: 48, tolerance: 0.24, omit: 6, width: 0.42, rareColors: true };
  const { count, priority } = measureCells(width, height, errors, weights);
  const variants = [];
  function add(id, layers) {
    if (layers) {
      const patch = `<g id="${id}">${layers}</g>`;
      variants.push(svg.replace(/<\/svg>\s*$/, patch + '\n</svg>\n'));
    }
  }
  for (const threshold of [5, 10]) {
    const layer = correctionLayer(image, request, { x: 0, y: 0, right: width, bottom: height },
      { ...repair, threshold, weight: 34, neighbors: 2 });
    add('hieu-chinh-mau-bong', layer);
  }
  const fine = { ...repair, colors: 38, omit: 3, tolerance: 0.20, width: 0.35, weight: 24, neighbors: 1 };
  for (const threshold of [4, 7]) {
    const layers = priority.map(area => correctionLayer(image, request, area,
      { ...fine, threshold })).join('');
    add('hieu-chinh-theo-o', layers);
  }
  return { svgs: variants, cells: count };
}

function retraceBaiduCells(image, request) {
  const { width, height } = image;
  const maxCells = Math.min(18, Math.floor(Math.ceil(width / gridStep(width, height))
    * Math.ceil(height / gridStep(width, height)) / 3));
  const { priority } = measureCells(width, height, request.errors, request.weights, maxCells);
  if (!priority.length || !hasOpaquePixelsOnly(image.data)) return [];
  const patches = priority.map(({ x, y, right, bottom }, index) => {
    const tile = { x, y, width: right - x, height: bottom - y };
    const patch = preparePatch(makePatch(image, tile, standardPixelBudget));
    const paths = tracePatch(patch, underpaintPreset) + tracePatch(patch, contourPreset);
    const id = `sua-vung-baidu-${index + 1}`;
    return `<clipPath id="${id}"><rect x="${x}" y="${y}" width="${tile.width}" height="${tile.height}"/></clipPath>`
      + `<g clip-path="url(#${id})"><g transform="translate(${x} ${y})">${paths}</g></g>`;
  });
  const counts = new Set([Math.min(6, patches.length), Math.min(12, patches.length), patches.length]);
  return Array.from(counts, count => request.svg.replace(/<\/svg>\s*$/,
    `<g id="sua-vung-baidu">${patches.slice(0, count).join('')}</g></svg>`));
}

function svgDocument(width, height, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" overflow="hidden">\n${body}\n</svg>\n`;
}

function hasOpaquePixelsOnly(data) {
  for (let alpha = 3; alpha < data.length; alpha += 4) {
    if (data[alpha] !== 255) return false;
  }
  return true;
}

function drawGridCandidate(image, step) {
  const { data, width, height } = image;
  const opaque = hasOpaquePixelsOnly(data);
  const overlap = opaque ? 2 : 0;
  const margin = Math.max(5, Math.round(step / 7));
  const total = Math.ceil(width / step) * Math.ceil(height / step);
  const fine = { colors: 44, tolerance: 0.21, omit: 5, width: 0.52, rareColors: true };
  const cells = [];
  const mesh = [];
  for (let x = step; x < width; x += step) mesh.push(`M${x} 0V${height}`);
  for (let y = step; y < height; y += step) mesh.push(`M0 ${y}H${width}`);
  const grid = `<path d="${mesh.join('')}" fill="none" stroke="#17664f" stroke-opacity=".55" vector-effect="non-scaling-stroke"/>`;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const right = Math.min(width, x + step), bottom = Math.min(height, y + step);
      const left = Math.max(0, x - margin), top = Math.max(0, y - margin);
      const tile = { x: left, y: top, width: Math.min(width, right + margin) - left,
        height: Math.min(height, bottom + margin) - top };
      const patch = preparePatch(makePatch(image, tile, standardPixelBudget));
      const paths = tracePatch(patch, underpaintPreset) + tracePatch(patch, fine);
      const id = `o-luoi-${cells.length + 1}`;
      // Keep the source coordinates. On opaque images neighboring cells overlap
      // so fractional display scaling cannot reveal the transparent background.
      const clipRight = Math.min(width, right + overlap);
      const clipBottom = Math.min(height, bottom + overlap);
      cells.push(`<defs><clipPath id="${id}"><rect x="${x}" y="${y}" width="${clipRight - x}" height="${clipBottom - y}" shape-rendering="crispEdges"/></clipPath></defs>`
        + `<g clip-path="url(#${id})"><g transform="translate(${left} ${top})">${paths}</g></g>`);
    }
    if (cells.length < total) {
      self.postMessage({ type: 'grid-draft', completed: cells.length, total,
        svg: svgDocument(width, height, cells.join('\n') + grid) });
    }
  }
  return svgDocument(width, height, `<g id="luoi-svg">${cells.join('\n')}</g>`);
}

let refinementImage;

self.onmessage = ({ data: request }) => {
  if (request.type === 'refine') {
    let result = { svgs: [], cells: 0 };
    try {
      if (refinementImage) {
        result = shadeCorrections(refinementImage, request);
        if (request.baiduOnly) {
          result.svgs.push(...retraceBaiduCells(refinementImage, request));
        }
        if (request.baidu) result.baiduSvgs = shadeCorrections(refinementImage, request.baidu).svgs;
      }
    } catch {
      // Keep already scored SVGs usable if optional refinement fails.
    } finally {
      refinementImage = null;
      self.postMessage({ type: 'refinement', ...result });
    }
    return;
  }
  const { width, height, pixels, light, baiduOnly } = request;
  try {
    const image = new ImageData(new Uint8ClampedArray(pixels), width, height);
    if (baiduOnly) {
      const canRefine = width * height <= 1800000;
      refinementImage = canRefine ? image : null;
      self.postMessage({ type: 'done', canRefine });
      return;
    }
    const tiles = findTiles(image);
    const choices = light ? lightPresets : tiles.length === 1 ? [...presets, finePreset, shadePreset] : presets;
    if (!light && tiles.length === 1 && width * height <= contourPreset.pixelBudget) choices.push(contourPreset);
    const useGrid = !light && tiles.length === 1 && width * height <= 1800000 && Math.min(width, height) >= 56;
    let candidateIndex = 0;
    self.postMessage({ type: 'start', tiles: tiles.length, candidates: choices.length + Number(useGrid),
      gridStep: useGrid ? gridStep(width, height) : 0 });
    if (useGrid) {
      const svg = drawGridCandidate(image, gridStep(width, height));
      self.postMessage({ type: 'candidate', index: ++candidateIndex, svg });
    }

    const patches = tiles.map(tile => preparePatch(makePatch(image, tile, light ? lightPixelBudget : standardPixelBudget)));
    // Coarse paint below the detail layer fills seams between adjacent colors.
    const underpaint = patches.map(patch => tracePatch(patch, underpaintPreset));
    let larger;
    for (const preset of choices) {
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
      const svg = svgDocument(width, height, groups.join('\n'));
      self.postMessage({ type: 'candidate', index: ++candidateIndex, svg });
    }
    const canRefine = !light && tiles.length === 1 && width * height <= 1800000;
    refinementImage = canRefine ? image : null;
    self.postMessage({ type: 'done', canRefine });
  } catch {
    self.postMessage({ type: 'error', message: 'Không thể vector hóa ảnh này.' });
  }
};
