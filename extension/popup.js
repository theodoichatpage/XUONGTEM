const status = document.querySelector('#status');

document.querySelector('#open').addEventListener('click', async () => {
  try {
    await chrome.tabs.create({ url: 'https://chatgpt.com/', active: false });
    status.textContent = 'Đã mở ChatGPT ở nền. Tab làm việc vẫn đang mở.';
  } catch {
    status.textContent = 'Không mở được ChatGPT.';
  }
});

document.querySelector('#import').addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const page = tab?.url && new URL(tab.url);
    const supported = page?.origin === 'https://xuongtem.vercel.app'
      || page?.origin === 'https://xuongtem-git-chatgpt-hai-tab-image-studio1.vercel.app'
      || page?.origin === 'https://xuongtem-git-baidu-mot-luong-image-studio1.vercel.app';
    if (!supported || !['/', '/pixel/'].includes(page.pathname)) {
      status.textContent = 'Mở trang So khớp pixel của Xưởng Tem trước khi nhập.';
      return;
    }
    const text = await navigator.clipboard.readText();
    if (!text.trim() || text.length > 16000) {
      status.textContent = 'Clipboard chưa có kết quả JSON phù hợp.';
      return;
    }
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [text],
      func(value) {
        const iframe = document.querySelector('#finish:not([hidden])');
        const target = iframe?.contentDocument ?? document;
        const field = target.querySelector('#ai-chat-result');
        const submit = target.querySelector('#ai-chat-apply');
        if (!field || !submit || !field.getClientRects().length || submit.disabled) return false;
        field.value = value;
        submit.click();
        return true;
      },
    });
    status.textContent = injected?.result
      ? 'Đã chuyển. Xem kết quả kiểm tra trên Xưởng Tem.'
      : 'Hãy tạo SVG và mở mục “Dùng ChatGPT ở tab riêng” trước.';
  } catch {
    status.textContent = 'Không đọc được Clipboard. Có thể dán JSON trực tiếp trên Xưởng Tem.';
  }
});

async function showUpdateStatus() {
  const label = document.querySelector('#extension-version');
  const current = chrome.runtime.getManifest().version;
  label.textContent = 'Phiên bản ' + current;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'xuongtem:check-version' });
    if (!result || result.error) return;
    if (result.hasUpdate) {
      label.textContent += ' · Có bản ' + result.latest;
      document.querySelector('#extension-update').hidden = false;
    }
  } catch {
    // The extension's main actions still work if the update check is unavailable.
  }
}

void showUpdateStatus();
