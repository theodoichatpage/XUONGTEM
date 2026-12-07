const fileInput = document.querySelector('#file');
const generate = document.querySelector('#generate');
const original = document.querySelector('#original');
const output = document.querySelector('#output');
const download = document.querySelector('#download');
const status = document.querySelector('#status');
const progress = {
  loading: 'Đang nạp mô hình SuperSVG trên CPU…',
  drawing: 'Đang phân vùng ảnh và dựng các nét chính…',
  refining: 'Đang bổ sung đường vector cho từng vùng…',
  optimizing: 'Đang đối chiếu pixel và tinh chỉnh các đường vector…',
};
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let inputUrl;
let outputUrl;
let accessKey;

async function request(path, options) {
  const send = () => fetch(path, {
    ...options, headers: { ...options?.headers, ...(accessKey && { Authorization: 'Bearer ' + accessKey }) },
  });
  let response = await send();
  if (response.status === 401) {
    accessKey = window.prompt('Nhập khóa truy cập Xưởng Tem để chạy SuperSVG.');
    if (accessKey) response = await send();
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Không kết nối được máy dựng SVG.');
  return data;
}

function clearResult() {
  if (outputUrl) URL.revokeObjectURL(outputUrl);
  output.removeAttribute('src');
  download.removeAttribute('href');
  output.hidden = download.hidden = true;
}

fileInput.addEventListener('change', () => {
  const file = fileInput.files[0];
  if (inputUrl) URL.revokeObjectURL(inputUrl);
  clearResult();
  original.hidden = generate.disabled = !file;
  if (file) original.src = inputUrl = URL.createObjectURL(file);
  status.textContent = file ? 'Ảnh đã sẵn sàng.' : 'Chọn ảnh để tạo SVG.';
});

generate.addEventListener('click', async () => {
  const file = fileInput.files[0];
  if (!file || generate.disabled) return;
  generate.disabled = fileInput.disabled = true;
  clearResult();
  status.textContent = progress.loading;
  try {
    const { id } = await request('/api/supersvg', {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    });
    while (true) {
      await delay(1000);
      const { phase, svg } = await request('/api/supersvg?job=' + encodeURIComponent(id));
      if (phase === 'ready') {
        outputUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        download.href = output.src = outputUrl;
        download.download = file.name.replace(/\.[^.]+$/, '') + '.svg';
        output.hidden = download.hidden = false;
        status.textContent = 'Đã hoàn thành SVG.';
        break;
      }
      if (!progress[phase]) throw new Error('SuperSVG dừng trước khi xuất SVG.');
      status.textContent = progress[phase];
    }
  } catch (error) {
    status.textContent = error.message;
  } finally {
    generate.disabled = fileInput.disabled = false;
  }
});
