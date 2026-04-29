// Background service worker — opens/closes the gesture overlay window
// and routes messages between overlay and YouTube content script

let overlayWindowId = null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  // Popup asks to open overlay
  if (msg.action === 'openOverlay') {
    openOrFocus(msg.tabId);
    return;
  }

  // Popup asks to close overlay
  if (msg.action === 'closeOverlay') {
    closeOverlay();
    return;
  }

  // Overlay sends gesture data → forward to YouTube content script
  if (msg.dest === 'content' && msg.tabId) {
    chrome.tabs.sendMessage(msg.tabId, {
      source: 'gesture',
      type:   msg.type,
      values: msg.values,
      delta:  msg.delta,
    }).catch(() => {});
  }
});

async function openOrFocus(tabId) {
  // If window already exists, just focus it
  if (overlayWindowId !== null) {
    try {
      await chrome.windows.update(overlayWindowId, { focused: true });
      return;
    } catch {
      overlayWindowId = null; // window was closed externally
    }
  }

  const win = await chrome.windows.create({
    url:    chrome.runtime.getURL(`overlay.html?tabId=${tabId}`),
    type:   'popup',
    width:  340,
    height: 480,
  });
  overlayWindowId = win.id;
}

function closeOverlay() {
  if (overlayWindowId !== null) {
    chrome.windows.remove(overlayWindowId).catch(() => {});
    overlayWindowId = null;
  }
}

// Track when the user closes the overlay window manually
chrome.windows.onRemoved.addListener((wid) => {
  if (wid === overlayWindowId) {
    overlayWindowId = null;
    chrome.storage.local.set({ enabled: false });
  }
});
