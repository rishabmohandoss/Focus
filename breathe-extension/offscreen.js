// Breathe — offscreen.js
// The CV pipeline. Runs entirely inside the offscreen document: owns the
// camera stream, FaceMesh + ObjectDetector inference, gaze tracking, the
// focus-loss state machine, and dev-mode telemetry. Never touches a
// user-facing page's DOM — only talks to background.js via runtime messages.
//
// A few message types below (CV_STATE, DEV_LOG, CAMERA_PREVIEW,
// PREVIEW_SUBSCRIBE/UNSUBSCRIBE) are not in the spec's core protocol list —
// they're small additions needed to drive the popup's live thumbnail, the
// dev panel's event log, and GET_STATUS without round-tripping. All other
// contexts that send/receive them are written to match.

'use strict';

const STATES = { FOCUSED: 'FOCUSED', LOSING_FOCUS: 'LOSING_FOCUS', LOST: 'LOST', COOLDOWN: 'COOLDOWN' };

const SENSITIVITY_PRESETS = {
  low:    { gazeWindow: { x: [0.25, 0.75], y: [0.20, 0.80] }, phoneConf: 0.80, phoneFrames: 5 },
  medium: { gazeWindow: { x: [0.35, 0.65], y: [0.30, 0.70] }, phoneConf: 0.65, phoneFrames: 3 },
  high:   { gazeWindow: { x: [0.42, 0.58], y: [0.38, 0.62] }, phoneConf: 0.50, phoneFrames: 2 },
};

// Head-pose window is fixed by the spec (not part of the sensitivity presets).
const HEAD_WINDOW = [0.30, 0.70];

const TARGET_FPS        = 15;
const FRAME_INTERVAL_MS = 1000 / TARGET_FPS;
const PHONE_CHECK_MS    = 200; // 5 fps, independent of FaceMesh cadence
const RECOVERY_GRACE_MS = 3000;
const PREVIEW_INTERVAL_MS = 350;

// ── Mutable settings, defaults match the storage schema ─
let settings = {
  breatheEnabled:  true,
  devMode:         false,
  gazeThresholdMs: 20000,
  cooldownMs:      120000,
  sensitivity:     'medium',
};

function applySettings(patch) {
  if (!patch) return;
  if ('breatheEnabled'  in patch) settings.breatheEnabled  = patch.breatheEnabled;
  if ('devMode'         in patch) settings.devMode         = patch.devMode;
  if ('gazeThresholdMs' in patch) settings.gazeThresholdMs = patch.gazeThresholdMs;
  if ('cooldownMs'      in patch) settings.cooldownMs      = patch.cooldownMs;
  if ('sensitivity'     in patch) settings.sensitivity     = patch.sensitivity;
  if ('breatheEnabled'  in patch) syncCameraState();
}

chrome.storage.sync.get(
  ['breatheEnabled', 'devMode', 'gazeThresholdMs', 'cooldownMs', 'sensitivity'],
  applySettings
);

// Stay in sync regardless of whether a context pushes via SET_SETTINGS or
// just writes to storage (e.g. TOGGLE_DEV_MODE going through background).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  const patch = {};
  for (const key of ['breatheEnabled', 'devMode', 'gazeThresholdMs', 'cooldownMs', 'sensitivity']) {
    if (key in changes) patch[key] = changes[key].newValue;
  }
  applySettings(patch);
});

// ── DOM handles ──────────────────────────────────────────
let videoEl, camCanvas, camCtx;

// ── Pipeline state ───────────────────────────────────────
let cvPaused      = false; // PAUSE_CV / RESUME_CV from background
let previewSubscribed = false;

let faceMesh, objectDetector;
let faceMeshBusy = false;
let lastPreviewTime = 0;
let lastPhoneCheckTime = 0;

let lastGaze   = { gazeX: 0.5, gazeY: 0.5 };
let lastHeadX  = 0.5;
let lastLandmarks = null;
let lastPhoneBox = null;
let lastPhoneConfidence = 0;
let phoneConsecutive = 0;
let phoneDetectedActive = false;

// FPS counter for the dev panel
const frameTimes = [];
let currentFps = 0;
function recordFrame(now) {
  frameTimes.push(now);
  while (frameTimes.length && now - frameTimes[0] > 1000) frameTimes.shift();
  currentFps = frameTimes.length;
}

// ── Focus-loss state machine ─────────────────────────────
let state = STATES.FOCUSED;
let lossStartTime     = null; // timestamp the "not focused" condition began
let lossTriggerReason = null; // 'gaze' | 'phone' — decides which message to emit
let recoveryStartTime = null;
let cooldownStartTime = null;

// Lightweight in-session stats for the dev panel.
const sessionStats = {
  triggersToday: 0,
  focusDurationsMs: [],
  longestFocusMs: 0,
  focusedSince: performance.now(),
};

function setState(next) {
  if (state === next) return;
  state = next;
  chrome.runtime.sendMessage({ type: 'CV_STATE', state }).catch(() => {});
}

function logEvent(message) {
  if (!settings.devMode) return;
  chrome.runtime.sendMessage({ type: 'DEV_LOG', message, ts: Date.now() }).catch(() => {});
}

function updateStateMachine(now, focused, phoneTriggered, phoneConfidence) {
  const preset = SENSITIVITY_PRESETS[settings.sensitivity];

  switch (state) {
    case STATES.FOCUSED: {
      const notFocused = !focused || phoneTriggered;
      if (notFocused) {
        if (lossStartTime === null) {
          lossStartTime = now;
          lossTriggerReason = phoneTriggered ? 'phone' : 'gaze';
          if (phoneTriggered) {
            logEvent(`Phone detected (confidence: ${(phoneConfidence * 100).toFixed(0)}%)`);
          } else {
            const reason = lastGaze.gazeX < preset.gazeWindow.x[0] ? 'looking left'
                         : lastGaze.gazeX > preset.gazeWindow.x[1] ? 'looking right'
                         : 'gaze drifted';
            logEvent(`Gaze lost — ${reason} (gaze_x: ${lastGaze.gazeX.toFixed(2)})`);
          }
        }
        // Phone takes priority as the reported reason if it appears mid-loss.
        if (phoneTriggered) lossTriggerReason = 'phone';
      } else {
        lossStartTime = null;
        lossTriggerReason = null;
      }

      if (lossStartTime !== null && now - lossStartTime >= settings.gazeThresholdMs) {
        setState(STATES.LOSING_FOCUS);
      }
      break;
    }

    case STATES.LOSING_FOCUS: {
      const streakSec = ((now - lossStartTime) / 1000).toFixed(1);
      if (lossTriggerReason === 'phone') {
        chrome.runtime.sendMessage({ type: 'PHONE_DETECTED', confidence: phoneConfidence }).catch(() => {});
      } else {
        chrome.runtime.sendMessage({ type: 'FOCUS_LOST' }).catch(() => {});
      }
      logEvent(`Trigger fired (${streakSec}s loss streak)`);

      sessionStats.triggersToday += 1;
      const focusedFor = now - sessionStats.focusedSince;
      sessionStats.focusDurationsMs.push(focusedFor);
      sessionStats.longestFocusMs = Math.max(sessionStats.longestFocusMs, focusedFor);

      recoveryStartTime = null;
      setState(STATES.LOST);
      break;
    }

    case STATES.LOST: {
      const recovering = focused && !phoneTriggered;
      if (recovering) {
        if (recoveryStartTime === null) recoveryStartTime = now;
        if (now - recoveryStartTime >= RECOVERY_GRACE_MS) {
          chrome.runtime.sendMessage({ type: 'FOCUS_RESTORED' }).catch(() => {});
          logEvent('Focus restored');
          lossStartTime = null;
          lossTriggerReason = null;
          recoveryStartTime = null;
          cooldownStartTime = now;
          setState(STATES.COOLDOWN);
        }
      } else {
        recoveryStartTime = null;
      }
      break;
    }

    case STATES.COOLDOWN: {
      if (now - cooldownStartTime >= settings.cooldownMs) {
        sessionStats.focusedSince = now;
        setState(STATES.FOCUSED);
      }
      break;
    }
  }
}

// ── Gaze tracking (spec algorithm) ───────────────────────
// Standard FaceMesh upper/lower eyelid landmarks — the spec names the iris
// and corner indices but not these; 159/145 and 386/374 are the canonical
// top/bottom contour points MediaPipe uses for the left/right eye.
const LEFT_EYE  = { outer: 33,  inner: 133, top: 159, bottom: 145, iris: 468 };
const RIGHT_EYE = { outer: 362, inner: 263, top: 386, bottom: 374, iris: 473 };
const NOSE_TIP  = 1;

function eyeGaze(landmarks, eye) {
  const iris  = landmarks[eye.iris];
  const outer = landmarks[eye.outer];
  const inner = landmarks[eye.inner];
  const top   = landmarks[eye.top];
  const bottom = landmarks[eye.bottom];
  return {
    x: (iris.x - inner.x) / (outer.x - inner.x),
    y: (iris.y - top.y)   / (bottom.y - top.y),
  };
}

function computeGaze(landmarks) {
  const left  = eyeGaze(landmarks, LEFT_EYE);
  const right = eyeGaze(landmarks, RIGHT_EYE);
  return {
    gazeX: (left.x + right.x) / 2,
    gazeY: (left.y + right.y) / 2,
  };
}

// FaceMesh landmarks from the JS API are already normalized to [0,1] across
// the frame, so head_center_x is simply nose.x — dividing by frame_width (as
// the spec's pseudocode literally shows) would double-normalize and collapse
// every reading toward zero.
function computeHeadX(landmarks) {
  return landmarks[NOSE_TIP].x;
}

function isLookingAtScreen(gaze, gazeWindow) {
  return gaze.gazeX >= gazeWindow.x[0] && gaze.gazeX <= gazeWindow.x[1]
      && gaze.gazeY >= gazeWindow.y[0] && gaze.gazeY <= gazeWindow.y[1];
}

function isFacingScreen(headX) {
  return headX >= HEAD_WINDOW[0] && headX <= HEAD_WINDOW[1];
}

// ── Dev frame payload ────────────────────────────────────
// Per gotcha #8, the dev panel reconstructs the overlay itself from the raw
// frame + landmark array — we just hand it a compressed JPEG (never raw
// ImageData, per the hard rules) plus the numeric telemetry it needs.
function sendDevFrame(now, gaze, headX, landmarks) {
  const frame = camCanvas.toDataURL('image/jpeg', 0.4);

  const avgFocusMs = sessionStats.focusDurationsMs.length
    ? sessionStats.focusDurationsMs.reduce((a, b) => a + b, 0) / sessionStats.focusDurationsMs.length
    : (now - sessionStats.focusedSince);

  chrome.runtime.sendMessage({
    type: 'DEV_FRAME',
    data: {
      frame,
      landmarks: landmarks ? landmarks.map(p => ({ x: p.x, y: p.y })) : [],
      gazeX: gaze.gazeX,
      gazeY: gaze.gazeY,
      headX,
      phoneConf: lastPhoneConfidence,
      phoneBox: lastPhoneBox, // {x, y, width, height} in 320x240 frame space, or null
      state,
      lossRemainingMs: lossStartTime !== null
        ? Math.max(0, settings.gazeThresholdMs - (now - lossStartTime)) : null,
      cooldownRemainingMs: state === STATES.COOLDOWN
        ? Math.max(0, settings.cooldownMs - (now - cooldownStartTime)) : null,
      fps: currentFps,
      stats: {
        triggersToday: sessionStats.triggersToday,
        avgFocusMs,
        longestFocusMs: sessionStats.longestFocusMs,
      },
    },
  }).catch(() => {});
}

// ── Live camera thumbnail for the popup (low-rate, opt-in) ─
function maybeSendPreview(now) {
  if (!previewSubscribed) return;
  if (now - lastPreviewTime < PREVIEW_INTERVAL_MS) return;
  lastPreviewTime = now;
  const frame = camCanvas.toDataURL('image/jpeg', 0.4);
  chrome.runtime.sendMessage({ type: 'CAMERA_PREVIEW', frame }).catch(() => {});
}

// ── Phone detection (5 fps, independent of FaceMesh) ──────
function checkPhoneDetection(now) {
  if (!objectDetector) return;
  if (now - lastPhoneCheckTime < PHONE_CHECK_MS) return;
  lastPhoneCheckTime = now;

  const preset = SENSITIVITY_PRESETS[settings.sensitivity];
  let result;
  try {
    result = objectDetector.detectForVideo(videoEl, Math.round(now));
  } catch (err) {
    return; // detector not ready for this frame yet
  }

  const detection = (result.detections || []).find(d =>
    d.categories.some(c => c.categoryName === 'cell phone' && c.score > preset.phoneConf)
  );

  if (detection) {
    phoneConsecutive += 1;
    lastPhoneConfidence = detection.categories.find(c => c.categoryName === 'cell phone').score;
    const box = detection.boundingBox;
    lastPhoneBox = box ? { x: box.originX, y: box.originY, width: box.width, height: box.height } : null;
  } else {
    phoneConsecutive = 0;
    lastPhoneConfidence = 0;
    lastPhoneBox = null;
  }

  phoneDetectedActive = phoneConsecutive >= preset.phoneFrames;
}

// ── Per-frame FaceMesh results ───────────────────────────
function onFaceMeshResults(results) {
  faceMeshBusy = false;

  const hasFace = !!(results.multiFaceLandmarks && results.multiFaceLandmarks.length);
  let gaze = lastGaze;
  let headX = lastHeadX;
  let landmarks = null;
  let focused = false;

  if (hasFace) {
    landmarks = results.multiFaceLandmarks[0];
    gaze  = computeGaze(landmarks);
    headX = computeHeadX(landmarks);
    lastGaze = gaze;
    lastHeadX = headX;
    lastLandmarks = landmarks;

    const preset = SENSITIVITY_PRESETS[settings.sensitivity];
    focused = isLookingAtScreen(gaze, preset.gazeWindow) && isFacingScreen(headX);
  }

  const now = performance.now();
  updateStateMachine(now, focused, phoneDetectedActive, lastPhoneConfidence);

  if (settings.devMode) sendDevFrame(now, gaze, headX, landmarks);
}

// ── Main 15 fps processing loop ──────────────────────────
// Timer-driven, NOT requestAnimationFrame: offscreen documents are never
// rendered, so Chrome never schedules animation frames in them — a rAF
// loop here simply never runs.
function processingTick() {
  const now = performance.now();

  if (cvPaused || !settings.breatheEnabled || !cameraStream) return;
  if (videoEl.readyState < 2) return; // no frame decoded yet
  recordFrame(now);

  camCtx.drawImage(videoEl, 0, 0, camCanvas.width, camCanvas.height);

  maybeSendPreview(now);
  checkPhoneDetection(now);

  if (!faceMeshBusy && faceMesh) {
    faceMeshBusy = true;
    faceMesh.send({ image: videoEl }).catch(() => { faceMeshBusy = false; });
  }
}

// ── Camera lifecycle ─────────────────────────────────────
// The stream is released (webcam light off) whenever the pipeline isn't
// analysing frames — user-disabled or paused — and reacquired on resume.
let cameraStream = null;
let cameraStarting = false;

async function startCamera() {
  if (cameraStream || cameraStarting) return;
  cameraStarting = true;
  try {
    // Retry transient failures: right after the permission tab's probe stream
    // stops, or while another app releases the device, the camera can briefly
    // report busy. Only give up on hard errors (denied, no device).
    for (let attempt = 1; ; attempt++) {
      try {
        cameraStream = await navigator.mediaDevices.getUserMedia({
          video: { width: 320, height: 240, facingMode: 'user' },
        });
        break;
      } catch (err) {
        const transient = err.name === 'NotReadableError' || err.name === 'AbortError';
        if (!transient || attempt >= 3) throw err;
        await new Promise((r) => setTimeout(r, 800));
      }
    }
    videoEl.srcObject = cameraStream;
    await videoEl.play();
    chrome.runtime.sendMessage({ type: 'CAMERA_READY' }).catch(() => {});
  } catch (err) {
    console.error('[Breathe] offscreen camera failed:', err.name, err.message);
    // Permission revoked/expired (e.g. a one-time "Allow this time" grant),
    // no device, or device stuck busy. Background resets cameraGranted so
    // the popup re-runs the permission flow instead of silently doing nothing.
    chrome.runtime.sendMessage({ type: 'CAMERA_ERROR', error: err.name }).catch(() => {});
    throw err;
  } finally {
    cameraStarting = false;
  }
}

function stopCamera() {
  if (!cameraStream) return;
  cameraStream.getTracks().forEach((t) => t.stop());
  cameraStream = null;
  videoEl.srcObject = null;
}

function syncCameraState() {
  if (!videoEl) return; // init() hasn't run yet
  if (!cvPaused && settings.breatheEnabled) {
    startCamera().catch(() => {});
  } else {
    stopCamera();
  }
}

function initFaceMeshPipeline() {
  faceMesh = new FaceMesh({
    locateFile: (file) => chrome.runtime.getURL(`lib/face_mesh/${file}`),
  });
  faceMesh.setOptions({
    maxNumFaces: 1,
    refineLandmarks: true, // required for iris landmarks 468-477
    minDetectionConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  faceMesh.onResults(onFaceMeshResults);
}

async function initObjectDetectorPipeline() {
  // vision_bundle.js is an ES module — it must be import()ed; a classic
  // <script> tag fails to parse it and defines no global.
  const { FilesetResolver, ObjectDetector } =
    (await import(chrome.runtime.getURL('lib/tasks_vision/vision_bundle.js'))).default;
  const fileset = await FilesetResolver.forVisionTasks(
    chrome.runtime.getURL('lib/tasks_vision/wasm')
  );
  objectDetector = await ObjectDetector.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath: chrome.runtime.getURL('lib/models/efficientdet_lite0.tflite'),
    },
    scoreThreshold: 0.3,
    runningMode: 'VIDEO',
  });
}

async function init() {
  videoEl   = document.getElementById('cam-video');
  camCanvas = document.getElementById('cam-canvas');
  camCtx    = camCanvas.getContext('2d', { willReadFrequently: true });

  initFaceMeshPipeline();
  await initObjectDetectorPipeline();
  setInterval(processingTick, FRAME_INTERVAL_MS);

  // Last, and without aborting init: a camera failure (already reported via
  // CAMERA_ERROR) must not stop the models loading — RETRY_CAMERA can bring
  // the pipeline up later without recreating the document.
  startCamera().catch(() => {});
}

init().catch((err) => console.error('[Breathe] offscreen init failed:', err));

// ── Cross-context messages into the pipeline ─────────────
chrome.runtime.onMessage.addListener((message) => {
  switch (message.type) {
    case 'SET_SETTINGS':
      applySettings(message.settings);
      break;
    case 'PAUSE_CV':
      cvPaused = true;
      syncCameraState();
      break;
    case 'RESUME_CV':
      cvPaused = false;
      syncCameraState();
      break;
    // User re-ran the permission flow while this document was already alive.
    case 'RETRY_CAMERA':
      syncCameraState();
      break;
    case 'PREVIEW_SUBSCRIBE':
      previewSubscribed = true;
      break;
    case 'PREVIEW_UNSUBSCRIBE':
      previewSubscribed = false;
      break;
  }
});
