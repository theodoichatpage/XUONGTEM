import './imagetracer_v1.2.6.js';

const assets = '/pixel/ocr-assets';

function asKey(text) {
  return text.normalize('NFC').toLocaleUpperCase('vi')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
}

function readShortCode(text) {
  return text.trim().replace(/[–—−]/g, '-').replace(/\s+/g, '');
}

function getImage(url) {
  const image = new Image();
  image.src = url;
  return image.decode().then(() => image);
}

function renderArea(image, bounds, maxDimension, processing = {}) {
  const { x, y, width, height } = bounds;
  const pad = processing.pad ?? 0;
  const scale = Math.min(4, maxDimension / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale)) + 2 * pad;
  canvas.height = Math.max(1, Math.round(height * scale)) + 2 * pad;
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, x, y, width, height, pad, pad, canvas.width - 2 * pad, canvas.height - 2 * pad);
  if (processing.gray || processing.red) {
    const raster = context.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < raster.data.length; i += 4) {
      const [r, g, b] = [raster.data[i], raster.data[i + 1], raster.data[i + 2]];
      const value = processing.red
        ? (r - g > 30 && r - b > 30 ? 0 : 255)
        : Math.round((54 * r + 183 * g + 19 * b) / 256);
      raster.data[i] = raster.data[i + 1] = raster.data[i + 2] = value;
    }
    context.putImageData(raster, 0, 0);
  }
  return { canvas, scale, pad };
}

function readLines(tsv, bounds, scale, pad) {
  if (!tsv) return [];
  const groups = new Map();
  for (const row of tsv.split('\n').slice(1)) {
    const [level, page, block, paragraph, line, , x, y, width, height, confidence, ...fields] = row.split('\t');
    const text = fields.join('\t').trim();
    const conf = Number(confidence);
    if (level !== '5' || !text || !Number.isFinite(conf) || conf < 0) continue;
    const left = bounds.x + (Number(x) - pad) / scale;
    const top = bounds.y + (Number(y) - pad) / scale;
    const right = left + Number(width) / scale;
    const bottom = top + Number(height) / scale;
    const key = [page, block, paragraph, line].join('/');
    const current = groups.get(key) ?? { words: [], confidence: 0, left, top, right, bottom };
    current.words.push(text);
    current.confidence += conf;
    current.left = Math.min(current.left, left);
    current.top = Math.min(current.top, top);
    current.right = Math.max(current.right, right);
    current.bottom = Math.max(current.bottom, bottom);
    groups.set(key, current);
  }
  return Array.from(groups.values(), entry => ({
    ...entry, text: entry.words.join(' '), confidence: entry.confidence / entry.words.length,
  }));
}

function similarPosition(first, second) {
  const width = Math.max(0, Math.min(first.right, second.right) - Math.max(first.left, second.left));
  const height = Math.max(0, Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top));
  const area = region => (region.right - region.left) * (region.bottom - region.top);
  return width * height > 0.55 * Math.min(area(first), area(second));
}

async function locateLines(worker, image, width, height) {
  const views = [
    { psm: '6', gray: true, x: Math.round(width * 0.08), y: Math.round(height * 0.053),
      width: Math.round(width * 0.86), height: Math.round(height * 0.065) },
    { psm: '7', red: true, x: Math.round(width * 0.535), y: Math.round(height * 0.862),
      width: Math.round(width * 0.405), height: Math.round(height * 0.076) },
    { psm: '11', gray: true, x: Math.round(width * 0.07), y: Math.round(height * 0.855),
      width: Math.round(width * 0.87), height: Math.round(height * 0.105) },
    // Small print codes can disappear in full-page OCR beneath larger red lettering.
    { psm: '7', gray: true, shortCode: true, x: Math.round(width * 0.83), y: Math.round(height * 0.927),
      width: Math.round(width * 0.095), height: Math.round(height * 0.035) },
    { psm: '11', x: 0, y: 0, width, height },
  ];
  const lines = [];
  for (const view of views) {
    if (view.width < 8 || view.height < 7) continue;
    const rendered = renderArea(image, view, view.gray || view.red ? 1500 : 1400,
      { gray: view.gray, red: view.red, pad: view.gray || view.red ? 20 : 0 });
    await worker.setParameters({ tessedit_pageseg_mode: view.psm });
    const { data } = await worker.recognize(rendered.canvas, {}, { text: true, tsv: true });
    for (const line of readLines(data.tsv, view, rendered.scale, rendered.pad)) {
      if (view.shortCode) {
        if (line.confidence < 45 || !/^\d{1,2}-\d{1,2}$/.test(readShortCode(line.text))) continue;
        line.shortCode = true;
      } else if (line.confidence < 60 || asKey(line.text).length < 4 || !/[\p{L}\p{N}]{2}/u.test(line.text)) continue;
      line.red = Boolean(view.red);
      const existing = lines.findIndex(other => similarPosition(line, other));
      if (existing === -1) lines.push(line);
      else if (!lines[existing].red && line.confidence > lines[existing].confidence) lines[existing] = line;
    }
  }
  return lines.sort((a, b) => b.confidence - a.confidence).slice(0, 10).sort((a, b) => a.top - b.top);
}

function rasterize(image, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, width, height);
  return context;
}

function identicalPixels(first, second, { x, y, width, height }) {
  const a = first.getImageData(x, y, width, height).data;
  const b = second.getImageData(x, y, width, height).data;
  return a.every((channel, i) => channel === b[i]);
}

async function checkLines(worker, original, output, references, active) {
  const checked = [];
  for (const row of references) {
    if (!active()) break;
    const pixelsMatch = identicalPixels(original, output, row.bounds);
    if (pixelsMatch) {
      checked.push({ ...row, result: row.original, matched: true, pixelsMatch });
      continue;
    }
    const result = await worker.recognize(renderArea(output.canvas, row.bounds, 1600, { gray: true, red: row.red, pad: 20 }).canvas);
    const reading = result.data.text.trim();
    checked.push({ ...row, result: reading, pixelsMatch,
      matched: row.shortCode ? readShortCode(row.original) === readShortCode(reading)
        : result.data.confidence >= 55 && asKey(row.original) === asKey(reading) });
  }
  return checked;
}

export async function checkText(inputUrl, outputUrl, width, height, active, repair, polish) {
  const [sourceImage, outputImage, engine] = await Promise.all([
    getImage(inputUrl), getImage(outputUrl), import(assets + '/tesseract.esm.min.js'),
  ]);
  if (!active()) return [];
  const original = rasterize(sourceImage, width, height);
  const output = rasterize(outputImage, width, height);
  const createWorker = engine.createWorker ?? engine.default?.createWorker;
  const worker = await createWorker('vie', 1, {
    workerPath: assets + '/worker.min.js',
    corePath: assets,
    langPath: assets,
    workerBlobURL: false,
  });
  try {
    const rows = await locateLines(worker, sourceImage, width, height);
    await worker.setParameters({ tessedit_pageseg_mode: '7' });
    const references = [];
    for (const row of rows) {
      if (!active()) break;
      const padding = Math.max(3, Math.round((row.bottom - row.top) * 0.28));
      const x = Math.max(0, Math.floor(row.left) - padding);
      const y = Math.max(0, Math.floor(row.top) - padding);
      const bounds = { x, y, width: Math.min(width, Math.ceil(row.right) + padding) - x,
        height: Math.min(height, Math.ceil(row.bottom) + padding) - y };
      const processing = { gray: true, red: row.red, pad: 20 };
      const base = await worker.recognize(renderArea(sourceImage, bounds, 1600, processing).canvas);
      const baseReading = base.data.confidence >= row.confidence - 5 && asKey(base.data.text)
        ? base.data.text.trim() : row.text;
      references.push({ original: row.shortCode ? readShortCode(row.text) : baseReading,
        bounds, red: row.red, shortCode: row.shortCode });
    }
    let checked = await checkLines(worker, original, output, references, active);
    const failed = checked.filter(row => !row.pixelsMatch);
    if (repair && active() && failed.length) {
      const revisedUrl = await repair(failed.map(row => row.bounds));
      if (revisedUrl && active()) {
        checked = await checkLines(worker, original,
          rasterize(await getImage(revisedUrl), width, height), references, active);
      }
    }
    if (!active() || !polish) return checked;
    for (let index = 0; index < checked.length && active(); index++) {
      const candidate = await polish(checked[index]);
      if (!candidate) continue;
      let accepted = false;
      try {
        const raster = rasterize(await getImage(candidate.url), width, height);
        const affected = references.flatMap((row, i) =>
          boundsIntersect(row.bounds, references[index].bounds) ? [i] : []);
        const validated = await checkLines(worker, original, raster,
          affected.map(i => references[i]), active);
        if (!active() || validated.length !== affected.length) break;
        const checks = validated.map((row, i) => ({
          sameReading: row.matched,
          sameShape: preservesGlyphShape(original, raster, row),
          otherRowPreserved: affected[i] === index || !checked[affected[i]].pixelsMatch || row.pixelsMatch,
        }));
        if (checks.some(check => !check.sameReading || !check.sameShape || !check.otherRowPreserved)) continue;
        candidate.accept();
        accepted = true;
        for (const [i, row] of validated.entries()) {
          const position = affected[i];
          checked[position] = { ...row, smoothed: position === index || checked[position].smoothed };
        }
      } finally {
        if (!accepted) candidate.discard();
      }
    }
    return checked;

  } finally {
    await worker.terminate();
  }
}

export function restoreTextPaths(svg, source, width, height, bounds, layerId = 'net-chu-goc') {
  const colorPaths = new Map();
  let budget = 60000;

  for (const area of bounds) {
    const x = Math.max(0, area.x - 2);
    const y = Math.max(0, area.y - 2);
    const right = Math.min(width, area.x + area.width + 2);
    const bottom = Math.min(height, area.y + area.height + 2);
    const size = (right - x) * (bottom - y);
    if (size > budget || size < 1) continue;

    let opaque = true;
    for (let row = y; row < bottom && opaque; row++) {
      for (let i = (row * width + x) * 4 + 3; i < (row * width + right) * 4; i += 4) {
        if (source[i] !== 255) { opaque = false; break; }
      }
    }
    if (!opaque) continue;
    budget -= size;

    // Merge horizontal runs of identical pixels into one editable path per color.
    for (let row = y; row < bottom; row++) {
      let col = x;
      while (col < right) {
        let offset = (row * width + col) * 4;
        const r = source[offset], g = source[offset + 1], b = source[offset + 2];
        let end = col + 1;
        for (offset += 4; end < right && source[offset] === r && source[offset + 1] === g
          && source[offset + 2] === b; offset += 4) end++;
        const color = (r << 16) | (g << 8) | b;
        const run = end - col;
        const path = `M${col} ${row}h${run}v1h-${run}z`;
        const commands = colorPaths.get(color);
        if (commands) commands.push(path);
        else colorPaths.set(color, [path]);
        col = end;
      }
    }
  }

  if (!colorPaths.size) return null;
  const paths = Array.from(colorPaths, ([color, commands]) =>
    `<path fill="#${color.toString(16).padStart(6, '0')}" d="${commands.join('')}"/>`);
  return svg.replace(/<\/svg>\s*$/, `<g id="${layerId}" shape-rendering="crispEdges">${paths.join('')}</g>\n</svg>\n`);
}

function ink(r, g, b, red) {
  return red ? r - Math.max(g, b) - 0.6 * Math.abs(g - b) - 63 : 135 - (0.2126 * r + 0.7152 * g + 0.0722 * b);
}

function boundsIntersect(a, b) {
  return a.x < b.x + b.width && b.x < a.x + a.width
    && a.y < b.y + b.height && b.y < a.y + a.height;
}

function preservesGlyphShape(original, result, row) {
  const { x, y, width, height } = row.bounds;
  const a = original.getImageData(x, y, width, height).data;
  const b = result.getImageData(x, y, width, height).data;
  let overlap = 0;
  let total = 0;
  for (let i = 0; i < a.length; i += 4) {
    const first = ink(a[i], a[i + 1], a[i + 2], row.red) > 0;
    const second = ink(b[i], b[i + 1], b[i + 2], row.red) > 0;
    if (first || second) total++;
    if (first && second) overlap++;
  }
  return total > 0 && overlap / total >= 0.76;
}

function smoothRow(source, sourceWidth, row) {
  const { x, y, width, height } = row.bounds;
  if (width * height > 18000 || height < 12 || row.shortCode || !row.matched) return '';
  const red = row.red;
  const patch = new ImageData(width, height);
  const edge = [[], [], []];
  const fill = [0, 0, 0];
  let dark = 0;
  for (let iy = 0; iy < height; iy++) {
    for (let ix = 0; ix < width; ix++) {
      const src = ((y + iy) * sourceWidth + x + ix) * 4;
      if (source[src + 3] !== 255) return '';
      const r = source[src], g = source[src + 1], b = source[src + 2];
      const strength = ink(r, g, b, red);
      const boundary = !ix || !iy || ix === width - 1 || iy === height - 1;
      if (boundary && strength < -12 && Math.min(r, g, b) >= 190) {
        edge[0].push(r);
        edge[1].push(g);
        edge[2].push(b);
      }
      if (strength > 32) {
        fill[0] += r;
        fill[1] += g;
        fill[2] += b;
        dark++;
      }
      const offset = (iy * width + ix) * 4;
      const intensity = Math.max(0, Math.min(255, 128 - strength));
      patch.data.fill(intensity, offset, offset + 3);
      patch.data[offset + 3] = 255;
    }
  }
  if (edge[0].length < (width + height) * 0.9 || dark < 14) return '';
  const paper = edge.map(values => {
    values.sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  });
  if (edge.some(values => values[Math.floor(values.length * 0.9)] - values[Math.floor(values.length * 0.1)] > 64)) return '';
  const maskCanvas = new OffscreenCanvas(width, height);
  maskCanvas.getContext('2d').putImageData(patch, 0, 0);
  const scale = 3;
  const sampled = new OffscreenCanvas(width * scale, height * scale).getContext('2d');
  sampled.imageSmoothingQuality = 'medium';
  sampled.drawImage(maskCanvas, 0, 0, width * scale, height * scale);
  const bitmap = sampled.getImageData(0, 0, width * scale, height * scale);
  for (let i = 0; i < bitmap.data.length; i += 4) {
    bitmap.data.fill(bitmap.data[i] < 128 ? 0 : 255, i, i + 3);
  }
  const color = fill.map(value => Math.round(value / dark)).join(',');
  const options = {
    pal: [{ r: 0, g: 0, b: 0, a: 255 }, { r: 255, g: 255, b: 255, a: 255 }],
    colorquantcycles: 1, ltres: 0.8, qtres: 0.6, pathomit: 3, roundcoords: -1,
    strokewidth: 0, scale: 1 / scale, rightangleenhance: true,
  };
  const tracer = self.ImageTracer;
  const traced = tracer.imagedataToTracedata(bitmap, options);
  const contours = traced.layers[0].map((shape, index) =>
    shape.isholepath ? '' : tracer.svgpathstring(traced, 0, index, options)).join('').replaceAll('rgb(0,0,0)', `rgb(${color})`);
  if (!contours) return '';
  return `<g transform="translate(${x} ${y})"><rect width="${width}" height="${height}" fill="rgb(${paper})"/>${contours}</g>`;
}

export function smoothTextPaths(svg, source, width, height, row) {
  if (width * height > 1800000) return null;
  const paths = smoothRow(source, width, row);
  if (!paths) return null;
  return svg.replace(/<\/svg>\s*$/, `<g class="net-chu-lam-sach">${paths}</g></svg>`);
}
