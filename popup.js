// Gesture Control — Popup Logic

const toggle = document.getElementById('toggle');
const badge  = document.getElementById('badge');
let isEnabled = false;

// Restore saved state
chrome.storage.local.get(['enabled'], r => {
  isEnabled = !!r.enabled;
  updateUI();
});

toggle.addEventListener('click', async () => {
  isEnabled = !isEnabled;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tid   = tab?.id;

  if (isEnabled) {
    // Tell content script to enable audio processing
    if (tid) chrome.tabs.sendMessage(tid, { action: 'enable' }).catch(() => {});
    // Tell background to open (or focus) the overlay window
    chrome.runtime.sendMessage({ action: 'openOverlay', tabId: tid });
  } else {
    // Tell content script to disable
    if (tid) chrome.tabs.sendMessage(tid, { action: 'disable' }).catch(() => {});
    // Close the overlay window
    chrome.runtime.sendMessage({ action: 'closeOverlay' });
  }

  chrome.storage.local.set({ enabled: isEnabled });
  updateUI();
});

function updateUI() {
  toggle.classList.toggle('on', isEnabled);
  badge.textContent = isEnabled ? 'ACTIVE — SHOW YOUR HAND' : 'INACTIVE';
  badge.classList.toggle('on', isEnabled);
}
