// Breathe — background.js
// Service worker. Brokers messages between the offscreen CV pipeline,
// the active tab's content script, and the popup. Owns the offscreen
// document lifecycle and tracks active-tab visibility for CV pausing.

const OFFSCREEN_URL = 'offscreen.html';

// Survives service-worker respawns (in-memory state does not).
async function getLastKnownState() {
  const { lastKnownState } = await chrome.storage.session.get(['lastKnownState']);
  return lastKnownState || 'FOCUSED';
}

function setLastKnownState(state) {
  chrome.storage.session.set({ lastKnownState: state });
}

// ── Defaults on install ─────────────────────────────────
// cameraGranted lives in storage.local (NOT sync): the OS/site camera grant
// is per-device, so syncing it would skip the permission flow on machines
// that never granted it.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['cameraGranted'], (local) => {
    chrome.storage.local.set({ cameraGranted: local.cameraGranted ?? false });
  });
  chrome.storage.sync.get(null, (existing) => {
    chrome.storage.sync.set({
      breatheEnabled:  existing.breatheEnabled  ?? true,
      devMode:         existing.devMode         ?? false,
      gazeThresholdMs: existing.gazeThresholdMs ?? 20000,
      cooldownMs:      existing.cooldownMs      ?? 120000,
      sensitivity:     existing.sensitivity     ?? 'medium',
      breatheSettings: existing.breatheSettings ?? {
        color: {
          name: 'Ocean',
          grad: 'radial-gradient(circle at 35% 35%, #8ecfff, #4a9eff 45%, #1a6ee0 75%, #0d4db8)',
          glow: 'rgba(74,158,255,0.55)',
          rgb:  [74, 158, 255]
        },
        timings: { in: 4, hold: 4, out: 4, hold2: 4 },
        pattern: 'box'
      }
    });
  });
});

// ── Offscreen document lifecycle ────────────────────────
async function ensureOffscreenDocument() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA'],
    justification: 'Runs on-device camera analysis (face mesh + object detection) to detect focus loss and trigger a breathing exercise. No video leaves the browser.'
  });
}

// The offscreen document does not survive a browser restart, so recreate it
// whenever the worker spawns and the camera was previously granted. Runs at
// top level (not just onStartup) to also cover SW respawns and re-enables.
async function resumePipelineIfGranted() {
  const { cameraGranted } = await chrome.storage.local.get(['cameraGranted']);
  if (cameraGranted) await ensureOffscreenDocument();
}

chrome.runtime.onStartup.addListener(() => { resumePipelineIfGranted(); });
resumePipelineIfGranted();

// ── Active tab helpers ───────────────────────────────────
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function sendToActiveTab(message) {
  const tab = await getActiveTab();
  if (tab?.id) chrome.tabs.sendMessage(tab.id, message).catch(() => {});
}

// ── CV pause/resume based on active-tab visibility ──────
// Mirrors `document.hidden` on the active tab: true whenever the tab
// isn't the foreground tab of a focused window.
async function isActiveTabVisible() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return false;
  const win = await chrome.windows.get(tab.windowId);
  return !!win.focused;
}

async function syncCVVisibility() {
  const visible = await isActiveTabVisible();
  // Dedupe via session storage: in-memory state would reset on SW respawn
  // while the (persistent) offscreen document could still be paused.
  const { activeTabVisible } = await chrome.storage.session.get(['activeTabVisible']);
  if (visible === activeTabVisible) return;
  chrome.storage.session.set({ activeTabVisible: visible });
  if (await chrome.offscreen.hasDocument()) {
    chrome.runtime.sendMessage({ type: visible ? 'RESUME_CV' : 'PAUSE_CV' }).catch(() => {});
  }
}

chrome.tabs.onActivated.addListener(() => { syncCVVisibility(); });
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete' || changeInfo.audible !== undefined) {
    syncCVVisibility();
  }
});

// ── Message routing ──────────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {

    case 'CAMERA_GRANTED':
      chrome.storage.local.set({ cameraGranted: true });
      // If the offscreen document already exists (e.g. after an earlier
      // camera failure), nudge it to reacquire the camera.
      ensureOffscreenDocument().then(() => {
        chrome.runtime.sendMessage({ type: 'RETRY_CAMERA' }).catch(() => {});
      });
      break;

    // offscreen.js failed to open the camera (grant expired — e.g. a
    // one-time "Allow this time" — device missing, or stuck busy). Reset the
    // grant so the popup falls back to the permission flow instead of
    // looking dead. The offscreen document is left alive so its console
    // stays inspectable via chrome://extensions → "Inspect views".
    case 'CAMERA_ERROR':
      chrome.storage.local.set({ cameraGranted: false, cameraError: message.error || null });
      break;

    case 'CAMERA_READY':
      chrome.storage.local.set({ cameraGranted: true, cameraError: null });
      break;

    case 'FOCUS_LOST':
    case 'PHONE_DETECTED':
      setLastKnownState('LOST');
      sendToActiveTab({ type: 'TRIGGER_BREATHE' });
      break;

    case 'FOCUS_RESTORED':
      setLastKnownState('FOCUSED');
      sendToActiveTab({ type: 'HIDE_ORB' });
      break;

    // Pushed by offscreen.js whenever its state machine transitions, so
    // GET_STATUS can report the live state without round-tripping.
    case 'CV_STATE':
      setLastKnownState(message.state);
      break;

    case 'GET_STATUS':
      Promise.all([
        getLastKnownState(),
        chrome.storage.local.get(['cameraGranted']),
        chrome.storage.sync.get(['breatheEnabled', 'devMode']),
      ]).then(([state, local, res]) => {
        sendResponse({
          state,
          cameraGranted: !!local.cameraGranted,
          breatheEnabled: res.breatheEnabled !== false,
          devMode: !!res.devMode,
        });
      });
      return true; // async sendResponse

    case 'SET_SETTINGS':
      // offscreen.js also receives this broadcast directly and applies it live.
      chrome.storage.sync.set(message.settings);
      break;

    case 'TOGGLE_DEV_MODE':
      chrome.storage.sync.set({ devMode: !!message.enabled });
      break;
  }
});
