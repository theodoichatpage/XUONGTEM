const { timingSafeEqual } = require('node:crypto');

function matches(received, expected) {
  if (typeof received !== 'string') return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function fail(response, status, error) {
  response.status(status).json({ error });
}

module.exports = async function supersvg(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  const { SUPERSVG_WORKER_URL: workerUrl, SUPERSVG_WORKER_TOKEN: workerToken,
    SUPERSVG_ACCESS_KEY: accessKey } = process.env;
  if (!workerUrl || !workerToken || !accessKey) {
    return fail(response, 503, 'Máy SuperSVG CPU chưa được kết nối với bản web này.');
  }
  if (!matches(request.headers.authorization, 'Bearer ' + accessKey)) {
    return fail(response, 401, 'Khóa truy cập Xưởng Tem chưa đúng.');
  }

  let endpoint;
  try {
    endpoint = new URL('/api/supersvg', workerUrl);
    if (endpoint.protocol !== 'https:') throw new Error('HTTPS required');
  } catch {
    return fail(response, 503, 'Máy SuperSVG CPU chưa được cấu hình đúng.');
  }
  const method = request.method;
  const headers = { Authorization: 'Bearer ' + workerToken };
  let body;
  if (method === 'GET') {
    const job = request.query.job;
    if (typeof job !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(job)) {
      return fail(response, 400, 'Mã lượt tạo SVG không hợp lệ.');
    }
    endpoint.pathname += '/' + job;
  } else if (method === 'POST') {
    const type = request.headers['content-type'];
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(type)) {
      return fail(response, 415, 'Chọn ảnh PNG, JPEG hoặc WebP.');
    }
    headers['Content-Type'] = type;
    const chunks = [];
    let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length > 4 * 1024 * 1024) return fail(response, 413, 'Ảnh tối đa 4 MB.');
      chunks.push(chunk);
    }
    body = Buffer.concat(chunks);
  } else {
    response.setHeader('Allow', 'GET, POST');
    return fail(response, 405, 'Phương thức không được hỗ trợ.');
  }

  try {
    const upstream = await fetch(endpoint, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(8000) });
    response.status(upstream.status).json(await upstream.json());
  } catch {
    return fail(response, 502, 'Không liên lạc được với máy SuperSVG CPU.');
  }
};

module.exports.config = { api: { bodyParser: false } };
