(() => {
  if (window === window.top) return;
  const supportedSites = [
    'https://xuongtem.vercel.app',
    'https://xuongtem-git-baidu-mot-luong-image-studio1.vercel.app',
  ];
  const ancestors = location.ancestorOrigins;
  const topOrigin = ancestors[ancestors.length - 1];
  if (!supportedSites.includes(topOrigin)) return;
  const original = document.getElementById('inputImage');
  const result = document.getElementById('resultImage');
  const generate = document.getElementById('generate');
  const download = document.getElementById('download');
  const statusLine = document.getElementById('statusLine');
  if (!original || !result || !generate || !download) return;

  let pending;
  let inputFile;
  const send = data => window.top.postMessage(data, topOrigin);
  const urlOf = image => image.getAttribute('src') || image.currentSrc || '';
  const rememberFile = file => {
    inputFile = file?.type?.startsWith('image/') ? file : null;
  };

  document.addEventListener('change', event => {
    if (event.target.matches?.('input[type="file"]')) rememberFile(event.target.files?.[0]);
  }, true);
  document.addEventListener('drop', event => rememberFile(event.dataTransfer?.files?.[0]), true);
  document.addEventListener('paste', event => {
    if (event.clipboardData?.files?.length) rememberFile(event.clipboardData.files[0]);
  }, true);
  document.getElementById('example')?.addEventListener('click', () => { inputFile = null; });

  generate.addEventListener('click', event => {
    if (!event.isTrusted || generate.disabled || !urlOf(original)) return;
    pending = { raster: inputFile, originalUrl: urlOf(original), previousSvgUrl: urlOf(result), started: false };
  }, true);

  async function transfer(job, resultUrl) {
    try {
      if (![job.originalUrl, resultUrl].every(url => url.startsWith('blob:') || url.startsWith('data:image/')
        || new URL(url, location.href).origin === location.origin)) throw Error('Ảnh không thuộc bản dựng.');
      const read = async url => {
        const response = await fetch(url);
        if (!response.ok) throw Error('Không đọc được bản dựng.');
        return response.blob();
      };
      const [raster, svg] = await Promise.all([job.raster ?? read(job.originalUrl), read(resultUrl)]);
      if (pending !== job) return;
      if (!raster.type.startsWith('image/') || svg.type !== 'image/svg+xml') throw Error('Kiểu tệp không hợp lệ.');
      send({ type: 'xuongtem:baidu-ready', original: raster, svg });
    } catch {
      if (pending === job) send({ type: 'xuongtem:baidu-read-failed' });
    } finally {
      if (pending === job) pending = null;
    }
  }

  const observer = new MutationObserver(() => {
    if (!pending || pending.transferring) return;
    if (inputFile !== pending.raster || (!pending.raster && urlOf(original) !== pending.originalUrl)) {
      pending = null;
      return;
    }
    const message = statusLine?.textContent.trim() ?? '';
    if (generate.disabled && download.disabled) {
      pending.started = true;
      const phase = /streaming/i.test(message) ? 'drawing' : 'waiting';
      if (pending.phase !== phase) {
        pending.phase = phase;
        send({ type: 'xuongtem:baidu-progress', phase });
      }
      return;
    }
    if (!pending.started || generate.disabled) return;
    const resultUrl = urlOf(result);
    if (!download.disabled && resultUrl && resultUrl !== pending.previousSvgUrl) {
      pending.transferring = true;
      void transfer(pending, resultUrl);
      return;
    }
    const httpCode = message.match(/\bHTTP\s+(\d{3})\b/i)?.[1];
    if (httpCode) {
      pending = null;
      send({ type: 'xuongtem:baidu-failed', httpCode: Number(httpCode) });
    }
  });
  for (const target of [generate, download, original, result]) {
    observer.observe(target, { attributes: true, attributeFilter: ['disabled', 'src', 'srcset'] });
  }
  if (statusLine) observer.observe(statusLine, { childList: true, characterData: true, subtree: true });
})();
