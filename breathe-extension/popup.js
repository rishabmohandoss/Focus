// popup.js

const PATTERN_LABELS = {
  box:       'Box · 4·4·4·4',
  calm46:    '4-6 Calm',
  p478:      '4-7-8',
  coherence: 'Coherence · 6·6',
  custom:    'Custom',
};

const STATE_LABELS = {
  FOCUSED:      'focused',
  LOSING_FOCUS: 'losing focus',
  LOST:         'lost',
  COOLDOWN:     'cooldown',
};

const STATE_DOT_CLASS = {
  FOCUSED:      'state-focused',
  LOSING_FOCUS: 'state-losing',
  LOST:         'state-lost',
  COOLDOWN:     'state-cooldown',
};

const viewPermission = document.getElementById('view-permission');
const viewMain       = document.getElementById('view-main');

init();

async function init() {
  // local, not sync — the camera grant is per-device (see background.js)
  const { cameraGranted } = await chrome.storage.local.get(['cameraGranted']);
  if (cameraGranted) {
    showMainView();
  } else {
    showPermissionView();
  }
}

// ── First-run camera permission flow ─────────────────────
function showPermissionView() {
  viewPermission.hidden = false;
  viewMain.hidden = true;

  const btnAllow = document.getElementById('btn-allow-camera');
  const btnRetry = document.getElementById('btn-retry');

  // getUserMedia must NOT be called from the popup: the OS camera-permission
  // prompt steals focus, the popup closes, and Chrome cancels the promise
  // with NotAllowedError before the user can respond. Run the probe in a
  // full standalone tab instead, which stays open independently.
  function openCameraPermissionTab() {
    chrome.tabs.create({ url: chrome.runtime.getURL('camera-permission.html') });
    window.close();
  }

  btnAllow.addEventListener('click', openCameraPermissionTab);
  btnRetry.addEventListener('click', openCameraPermissionTab);
}

// ── Main settings view ───────────────────────────────────
function showMainView() {
  viewPermission.hidden = true;
  viewMain.hidden = false;
  loadMainView();
  refreshStatus();
  subscribeToPreview();
}

function loadMainView() {
  chrome.storage.sync.get(
    ['breatheSettings', 'breatheEnabled', 'gazeThresholdMs', 'cooldownMs', 'sensitivity', 'devMode'],
    (res) => {
      const s = res.breatheSettings || {};

      if (s.color && s.color.name) {
        document.getElementById('curr-color').textContent = s.color.name;
        document.getElementById('popup-orb').style.background = s.color.grad;
        document.getElementById('popup-orb').style.boxShadow = `0 0 10px ${s.color.glow}`;
      }
      if (s.pattern) {
        document.getElementById('curr-pattern').textContent = PATTERN_LABELS[s.pattern] || 'Custom';
      }

      const toggleActive = document.getElementById('toggle-active');
      toggleActive.classList.toggle('on', res.breatheEnabled !== false);
      toggleActive.addEventListener('click', () => {
        const nowOn = toggleActive.classList.toggle('on');
        const settings = { breatheEnabled: nowOn };
        chrome.storage.sync.set(settings);
        chrome.runtime.sendMessage({ type: 'SET_SETTINGS', settings });
      });

      const selGaze        = document.getElementById('sel-gaze-threshold');
      const selCooldown    = document.getElementById('sel-cooldown');
      const selSensitivity = document.getElementById('sel-sensitivity');
      if (res.gazeThresholdMs) selGaze.value        = res.gazeThresholdMs;
      if (res.cooldownMs)      selCooldown.value    = res.cooldownMs;
      if (res.sensitivity)     selSensitivity.value = res.sensitivity;

      selGaze.addEventListener('change', () => {
        const settings = { gazeThresholdMs: +selGaze.value };
        chrome.storage.sync.set(settings);
        chrome.runtime.sendMessage({ type: 'SET_SETTINGS', settings });
      });
      selCooldown.addEventListener('change', () => {
        const settings = { cooldownMs: +selCooldown.value };
        chrome.storage.sync.set(settings);
        chrome.runtime.sendMessage({ type: 'SET_SETTINGS', settings });
      });
      selSensitivity.addEventListener('change', () => {
        const settings = { sensitivity: selSensitivity.value };
        chrome.storage.sync.set(settings);
        chrome.runtime.sendMessage({ type: 'SET_SETTINGS', settings });
      });

      const toggleDev = document.getElementById('toggle-dev');
      toggleDev.classList.toggle('on', !!res.devMode);
      toggleDev.addEventListener('click', () => {
        const nowOn = toggleDev.classList.toggle('on');
        chrome.storage.sync.set({ devMode: nowOn });
        chrome.runtime.sendMessage({ type: 'TOGGLE_DEV_MODE', enabled: nowOn });
        if (nowOn) openDevPanel();
      });
    }
  );
}

function applyStatus(state) {
  const dot   = document.getElementById('status-dot');
  const label = document.getElementById('state-label');
  if (!dot || !label) return;
  dot.className = 'status-dot ' + (STATE_DOT_CLASS[state] || 'state-focused');
  label.textContent = `Focus orb · ${STATE_LABELS[state] || 'focused'}`;
}

function refreshStatus() {
  chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (res) => {
    if (res?.state) applyStatus(res.state);
  });
}

function openDevPanel() {
  chrome.windows.create({
    url: chrome.runtime.getURL('devtools.html'),
    type: 'popup',
    width: 920,
    height: 600,
  });
}

// ── Live camera thumbnail ─────────────────────────────────
// offscreen.js only renders frames while someone is subscribed, so the
// popup announces itself on open and unsubscribes on close.
function subscribeToPreview() {
  chrome.runtime.sendMessage({ type: 'PREVIEW_SUBSCRIBE' });
  window.addEventListener('unload', () => {
    chrome.runtime.sendMessage({ type: 'PREVIEW_UNSUBSCRIBE' });
  });
}

chrome.runtime.onMessage.addListener((message) => {
  switch (message.type) {
    case 'CAMERA_PREVIEW': {
      const img = document.getElementById('camera-thumb');
      const placeholder = document.getElementById('camera-placeholder');
      if (img) {
        img.src = message.frame;
        img.hidden = false;
        if (placeholder) placeholder.hidden = true;
      }
      break;
    }
    case 'CV_STATE':
      applyStatus(message.state);
      break;
  }
});
