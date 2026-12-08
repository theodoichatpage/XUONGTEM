import { timingSafeEqual, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Sandbox } from '@vercel/sandbox';

const setupName = 'xuongtem-supersvg-model-v1';
const allowedMedia = ['image/png', 'image/jpeg', 'image/webp'];
const namePattern = /^xuongtem-job-[a-f0-9-]{36}$/;
const phasePattern = /^(loading|drawing|refining|optimizing|ready|failed)$/;

function matches(received, expected) {
  if (typeof received !== 'string') return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function fail(response, status, error) {
  response.status(status).json({ error });
}

async function requestImage(request) {
  const type = request.headers['content-type'];
  if (!allowedMedia.includes(type)) return { error: 'Chọn ảnh PNG, JPEG hoặc WebP.', code: 415 };
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) return { error: 'Ảnh tối đa 4 MB.', code: 413 };
    chunks.push(chunk);
  }
  if (!size) return { error: 'Chưa có ảnh gốc.', code: 400 };
  return { bytes: Buffer.concat(chunks), type };
}

async function readState(sandbox, path) {
  return (await sandbox.readFileToBuffer({ path }))?.toString().trim();
}

async function setupSandbox(Sandbox, action, response) {
  if (action === 'prepare') {
    const sandbox = await Sandbox.getOrCreate({ name: setupName, persistent: false, resources: { vcpus: 2 },
      architecture: 'amd64', timeout: 900_000 });
    try {
      const previous = await readState(sandbox, 'setup-state');
      if (previous && previous !== 'failed') return response.status(200).json({ phase: previous });
      const files = await Promise.all(['bootstrap.sh', 'job.py', 'run.py'].map(async path => ({
        path, content: await readFile(join(process.cwd(), 'supersvg', path)),
      })));
      await sandbox.writeFiles(files);
      const command = await sandbox.runCommand({ cmd: 'bash', args: ['bootstrap.sh'], detached: true, timeoutMs: 780_000 });
      await sandbox.writeFiles([{ path: 'setup-command', content: command.cmdId }]);
      return response.status(202).json({ phase: 'installing' });
    } catch (error) {
      await sandbox.stop().catch(() => {});
      throw error;
    }
  }
  const sandbox = await Sandbox.get({ name: setupName, resume: false });
  if (sandbox.status !== 'running') return response.status(200).json({ phase: sandbox.status });
  const phase = await readState(sandbox, 'setup-state');
  if (action === 'snapshot') {
    if (phase !== 'ready') return fail(response, 409, 'Mô hình CPU chưa cài xong.');
    const snapshot = await sandbox.snapshot({ expiration: 30 * 24 * 60 * 60 * 1000 });
    return response.status(200).json({ snapshotId: snapshot.snapshotId });
  }
  if (phase === 'failed') {
    const id = await readState(sandbox, 'setup-command');
    const command = id ? await sandbox.getCommand(id) : null;
    const log = command ? ((await command.stdout()) + '\n' + (await command.stderr())).slice(-3000) : '';
    // Only the signed-in project operator can see installation diagnostics.
    return response.status(200).json({ phase, log });
  }
  return response.status(200).json({ phase: phase || 'installing' });
}

async function runSandbox(Sandbox, request, response, snapshotId) {
  if (request.method === 'POST') {
    const image = await requestImage(request);
    if (image.error) return fail(response, image.code, image.error);
    const sandbox = await Sandbox.create({ name: 'xuongtem-job-' + randomUUID(), source: { type: 'snapshot', snapshotId },
      persistent: false, resources: { vcpus: 2 }, networkPolicy: 'deny-all', timeout: 300_000 });
    try {
      await sandbox.writeFiles([{ path: 'upload', content: image.bytes }]);
      await sandbox.runCommand({ cmd: './.venv/bin/python', args: ['job.py'], detached: true, timeoutMs: 260_000 });
      return response.status(202).json({ id: sandbox.name });
    } catch (error) {
      await sandbox.stop().catch(() => {});
      throw error;
    }
  }
  const id = request.query.job;
  if (typeof id !== 'string' || !namePattern.test(id) || id === setupName) {
    return fail(response, 400, 'Mã lượt tạo SVG không hợp lệ.');
  }
  const sandbox = await Sandbox.get({ name: id, resume: false });
  if (sandbox.status !== 'running') return response.status(200).json({ phase: 'failed' });
  const state = await readState(sandbox, 'job-state');
  const phase = state && phasePattern.test(state) ? state : 'loading';
  if (phase === 'ready') {
    const svg = await readState(sandbox, 'input.svg');
    if (!svg) return fail(response, 502, 'Máy CPU chưa xuất được tệp SVG.');
    await sandbox.stop().catch(() => {});
    return response.status(200).json({ phase, svg });
  }
  if (phase === 'failed') await sandbox.stop().catch(() => {});
  return response.status(200).json({ phase });
}

async function runRemote(request, response, workerUrl, workerToken) {
  const endpoint = new URL('/api/supersvg', workerUrl);
  if (endpoint.protocol !== 'https:') return fail(response, 503, 'Máy CPU chưa được cấu hình đúng.');
  const headers = { Authorization: 'Bearer ' + workerToken };
  let body;
  if (request.method === 'GET') {
    const job = request.query.job;
    if (typeof job !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(job)) {
      return fail(response, 400, 'Mã lượt tạo SVG không hợp lệ.');
    }
    endpoint.searchParams.set('job', job);
  } else {
    const image = await requestImage(request);
    if (image.error) return fail(response, image.code, image.error);
    body = image.bytes;
    headers['Content-Type'] = image.type;
  }
  const result = await fetch(endpoint, { method: request.method, headers, body,
    redirect: 'error', signal: AbortSignal.timeout(8000) });
  return response.status(result.status).json(await result.json());
}

export default async function supersvg(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  const { SUPERSVG_WORKER_URL: workerUrl, SUPERSVG_WORKER_TOKEN: workerToken,
    SUPERSVG_ACCESS_KEY: accessKey, SUPERSVG_SNAPSHOT_ID: snapshotId } = process.env;
  if (!accessKey) return fail(response, 503, 'Máy SuperSVG CPU chưa được kết nối với bản web này.');
  if (!matches(request.headers.authorization, 'Bearer ' + accessKey)) {
    return fail(response, 401, 'Khóa truy cập Xưởng Tem chưa đúng.');
  }
  if (!['GET', 'POST'].includes(request.method)) {
    response.setHeader('Allow', 'GET, POST');
    return fail(response, 405, 'Phương thức không được hỗ trợ.');
  }
  try {
    const setup = request.query.setup;
    if (setup && process.env.VERCEL_ENV === 'production') return fail(response, 404, 'Không tìm thấy đường dẫn.');
    if ((setup === 'status' && request.method === 'GET')
      || (['prepare', 'snapshot'].includes(setup) && request.method === 'POST')) {
      return await setupSandbox(Sandbox, setup, response);
    }
    if (workerUrl && workerToken) return await runRemote(request, response, workerUrl, workerToken);
    if (snapshotId) {
      return await runSandbox(Sandbox, request, response, snapshotId);
    }
    return fail(response, 503, 'Máy SuperSVG CPU chưa cài xong.');
  } catch (error) {
    console.error('SuperSVG service', error.name, error.message);
    return fail(response, 502, 'Không liên lạc được với máy SuperSVG CPU.');
  }
};

export const config = { api: { bodyParser: false } };
