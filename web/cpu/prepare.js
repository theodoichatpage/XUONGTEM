const key = document.getElementById('key');
const status = document.getElementById('status');
let timer;
let pending = false;
const active = new Set(['installing', 'building', 'weights']);

async function update(action) {
  if (pending) return;
  pending = true;
  clearTimeout(timer);
  status.textContent = 'Đang kết nối…';
  try {
    const response = await fetch('/api/supersvg?setup=' + action, {
      method: action === 'status' ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + key.value.trim() },
    });
    const result = await response.json();
    status.textContent = result.error || result.snapshotId || [result.phase, result.log].filter(Boolean).join('\n');
    if (response.ok && active.has(result.phase)) timer = setTimeout(() => update('status'), 6000);
  } catch {
    status.textContent = 'Chưa nhận được trạng thái từ Vercel.';
  } finally {
    pending = false;
  }
}

for (const button of document.querySelectorAll('[data-action]')) {
  button.addEventListener('click', () => update(button.dataset.action));
}
