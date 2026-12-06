const updateAlarm = 'xuongtem-check-update';
const versionUrl = 'https://xuongtem.vercel.app/extension-version.json';
const versionPattern = /^\d{1,5}(\.\d{1,5}){1,3}$/;

function isNewer(latest, current) {
  const a = latest.split('.').map(Number);
  const b = current.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

async function checkForUpdate() {
  const current = chrome.runtime.getManifest().version;
  try {
    const response = await fetch(versionUrl, {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error('Version unavailable');
    const { version: latest } = await response.json();
    if (typeof latest !== 'string' || !versionPattern.test(latest)) throw Error('Invalid version');
    const hasUpdate = isNewer(latest, current);
    await chrome.action.setBadgeText({ text: hasUpdate ? 'Mới' : '' });
    return { current, latest, hasUpdate };
  } catch {
    return { current, error: true };
  }
}

async function startUpdateChecks() {
  if (!await chrome.alarms.get(updateAlarm)) {
    await chrome.alarms.create(updateAlarm, { periodInMinutes: 360 });
  }
  await checkForUpdate();
}

chrome.runtime.onInstalled.addListener(startUpdateChecks);
chrome.runtime.onStartup.addListener(startUpdateChecks);
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === updateAlarm) void checkForUpdate();
});
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'xuongtem:check-version' || sender.id !== chrome.runtime.id) return false;
  checkForUpdate().then(sendResponse);
  return true;
});
