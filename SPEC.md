# Breathe — Computer Vision Focus Orb
## Chrome Extension Project Spec

---

## What This Is

A Chrome extension that uses the device camera to detect when the user loses focus — by tracking eye gaze direction and detecting phone use — then triggers a full-screen WebGL shader animation followed by a breathing orb in the bottom-left corner. The orb guides the user back to focus through timed breathwork.

This is not a background monitoring tool. The camera runs only while the extension is active and the user has granted permission. All processing is local, on-device. No frames or data leave the browser.

---

## Repository Structure

```
breathe-extension/
├── manifest.json
├── background.js
├── offscreen.html          # Offscreen document — runs camera + CV pipeline
├── offscreen.js            # MediaPipe + OpenCV.js processing lives here
├── content.js              # Injected into pages — renders shader + orb + context menu
├── content.css
├── popup.html              # Extension popup — settings + camera permission flow
├── popup.js
├── devtools.html           # Dev mode panel (landmark overlay, gaze vectors, logs)
├── devtools.js
└── icons/
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```

---

## Manifest Requirements

- **Manifest version:** 3
- **Permissions:** `storage`, `offscreen`, `activeTab`
- **Host permissions:** `<all_urls>`
- **Camera:** Declare `"camera"` in permissions. `getUserMedia` is called from `offscreen.html`.
- **Offscreen:** The `offscreen` permission enables `chrome.offscreen.createDocument()` so the CV pipeline runs in a persistent hidden page that can access `getUserMedia` without being a visible tab.
- **Content scripts:** `content.js` + `content.css` injected at `document_idle` on `<all_urls>`.
- **Background:** service worker (`background.js`) brokers messages between offscreen and content scripts.

---

## Detection Pipeline (offscreen.js)

The entire CV pipeline runs in `offscreen.html`. It never touches the DOM of any user-facing page.

### Camera Setup

```
getUserMedia({ video: { width: 320, height: 240, facingMode: 'user' } })
  → hidden <video> element in offscreen.html
  → drawn to <canvas> each frame
  → OpenCV.js reads the canvas ImageData
  → MediaPipe reads the same video element
```

Use a low resolution (320×240) to keep CPU usage minimal. Target 15 fps for CV processing — no need for 60 fps.

### MediaPipe Models to Use

1. **FaceMesh** (`@mediapipe/face_mesh` or the CDN version)
   - 468 facial landmarks per frame
   - Use iris refinement landmarks (468–477) for precise gaze tracking
   - Key landmark indices:
     - Left eye corners: 33 (outer), 133 (inner)
     - Right eye corners: 362 (outer), 263 (inner)
     - Left iris center: 468
     - Right iris center: 473
     - Nose tip: 1
     - Chin: 152
     - Forehead: 10

2. **ObjectDetector** (`@mediapipe/tasks-vision` — ObjectDetector task)
   - Use the `efficientdet_lite0` model
   - Target class: `"cell phone"` (COCO label)
   - Run at 5 fps (separate from FaceMesh to save CPU)

### OpenCV.js Role

OpenCV handles frame-level preprocessing before feeding into MediaPipe, and post-processing for dev mode overlays:

- Convert frame to grayscale (`cv.cvtColor`)
- Apply mild Gaussian blur to reduce noise (`cv.GaussianBlur`, kernel 5×5)
- Histogram equalization to normalize lighting (`cv.equalizeHist`)
- In dev mode: draw landmark points, gaze vectors, bounding boxes onto a debug canvas

Load OpenCV.js from: `https://docs.opencv.org/4.8.0/opencv.js`

### Gaze Tracking Algorithm

```
For each frame with a detected face:

  1. Get iris center landmark (468 for left eye, 473 for right)
  2. Get eye corner landmarks (33, 133 for left; 362, 263 for right)
  3. Compute iris position as fraction across the eye width:
       gaze_x = (iris.x - inner_corner.x) / (outer_corner.x - inner_corner.x)
       gaze_y = (iris.y - eye_top.y) / (eye_bottom.y - eye_top.y)
  4. Average left and right gaze vectors
  5. "Looking at screen" = gaze_x in [0.35, 0.65] AND gaze_y in [0.30, 0.70]
  6. Head pose via nose tip horizontal position:
       head_center_x = nose.x / frame_width
       "Facing screen" = head_center_x in [0.30, 0.70]
  7. User is focused if: face detected AND looking at screen AND facing screen
```

### Focus Loss State Machine

```
States: FOCUSED → LOSING_FOCUS → LOST → COOLDOWN → FOCUSED

FOCUSED:
  Every frame: if gaze off-screen OR head turned OR phone detected → start loss_timer
  If loss_timer >= GAZE_LOSS_THRESHOLD_MS (default 20,000ms) → LOSING_FOCUS

LOSING_FOCUS:
  Send message to background.js → forward to active tab's content.js → trigger sequence
  → LOST

LOST:
  Orb is visible. Any activity or gaze return → start recovery_timer (3s grace period)
  After recovery_timer → COOLDOWN

COOLDOWN:
  Wait COOLDOWN_MS (default 120,000ms) before allowing next trigger
  → FOCUSED
```

### Phone Detection Logic

```
Run ObjectDetector every 200ms (5 fps)
If "cell phone" detected with confidence > 0.65 for >= 3 consecutive detections:
  → treat same as gaze loss, feed into focus loss state machine
```

### Message Protocol

All cross-context communication uses `chrome.runtime.sendMessage` / `chrome.tabs.sendMessage`.

```js
// offscreen.js → background.js
{ type: 'FOCUS_LOST' }
{ type: 'FOCUS_RESTORED' }
{ type: 'PHONE_DETECTED', confidence: 0.87 }
{ type: 'DEV_FRAME', data: { gazeX, gazeY, headX, landmarks, phoneConf, state } }

// background.js → content.js (active tab)
{ type: 'TRIGGER_BREATHE' }
{ type: 'HIDE_ORB' }

// popup.js → background.js
{ type: 'GET_STATUS' }
{ type: 'SET_SETTINGS', settings: { ... } }
{ type: 'TOGGLE_DEV_MODE', enabled: bool }
{ type: 'CAMERA_GRANTED' }
```

---

## Content Script (content.js + content.css)

Injected into every page. Listens for `TRIGGER_BREATHE` from the background worker.

### Shader Overlay

Full-screen WebGL canvas, `position: fixed`, `z-index: 2147483646`.

The GLSL fragment shader renders concentric rings radiating outward from center with:
- Organic wave distortion on ring paths (polar sin waves)
- Smooth noise for organic texture variation
- Color tinted to match the user's selected orb color (passed as `u_color` uniform)
- Fade in (0.6s) and fade out (0.6s) at start and end of `SHADER_DURATION_MS`
- Vignette darkening toward edges

Shader plays for 3,800ms then dissolves into the orb.

### Breathing Orb

- `position: fixed`, bottom-left, `24px` from each edge
- 72×72px circle with radial gradient + glow box-shadow
- Animated via CSS `@keyframes` — scale 0.85 → 1.08 → 0.85
- Keyframe timing generated dynamically to match user's breath pattern (in/hold/out/hold2 seconds)
- Two concentric ring `div`s pulse in sync
- Phase label above orb cycles: "inhale" → "hold" → "exhale" → "hold" timed to breath cycle
- Spring entrance: `transform: scale(0.6)` → `scale(1)` with `cubic-bezier(0.34, 1.56, 0.64, 1)`
- Right-click opens context menu (see below)
- Auto-hides after 30s or when `FOCUS_RESTORED` message received

### Context Menu (right-click on orb)

Dark floating panel, `position: fixed`, positioned above/left of orb avoiding viewport edges.

Sections:
1. **Focus mode chips** — Deep Work, Creative, Calm Down, Energise. Each maps to a breath pattern preset.
2. **Breath pattern grid** — 2×2 grid of pattern cards. Patterns: Box (4·4·4·4), 4-6 Calm, 4-7-8, Coherence (6·6).
3. **Custom timing** — Four stepper fields: IN / HOLD / OUT / HOLD. Range 0–12s each.
4. **Orb colour** — 8 swatches: Ocean, Amethyst, Forest, Rose, Ember, Iris, Sky, Mint.
5. **Footer** — Cancel / Save buttons. Save persists to `chrome.storage.sync` and posts `SET_SETTINGS` to background.

---

## Popup (popup.html + popup.js)

Shown when user clicks the extension icon.

### First-Run Camera Permission Flow

If camera not yet granted:
1. Show a centered card explaining what camera access is used for ("on-device only, never recorded or transmitted")
2. "Allow camera access" button → calls `navigator.mediaDevices.getUserMedia({ video: true })` from the popup page
3. On success → send `CAMERA_GRANTED` to background → background creates the offscreen document
4. On failure → show error state with retry button

### Main Settings View (after permission granted)

- Toggle: Extension active (on/off)
- Status indicator: dot showing current state (Focused / Losing focus / Lost / Cooldown)
- Sliders or selects:
  - Gaze loss threshold: 10s / 20s / 30s / 60s
  - Cooldown between triggers: 1 min / 2 min / 5 min / 10 min
  - Detection sensitivity: Low / Medium / High (adjusts gaze window size and phone confidence threshold)
- Current pattern and orb color display
- Dev mode toggle (shows/hides the dev panel)
- Camera preview thumbnail (small, live, so user can see what the camera sees)

---

## Dev Mode (devtools.html + devtools.js)

Activated via toggle in popup. Opens as a separate extension page (`chrome.windows.create` with the devtools page URL).

### Left Panel — Live Camera Feed with Overlays

Rendered by drawing to a `<canvas>` using `DEV_FRAME` messages from the offscreen pipeline:
- Raw camera frame as background
- Green dots at each of the 468 FaceMesh landmarks
- Cyan lines from iris center to eye corners (gaze vector visualization)
- Yellow arrow indicating estimated gaze direction
- Red bounding box if phone detected (with confidence %)
- Colored border around the whole frame: green = FOCUSED, amber = LOSING_FOCUS, red = LOST

### Right Panel — State + Metrics

- Current state badge (FOCUSED / LOSING_FOCUS / LOST / COOLDOWN)
- Gaze X/Y values (live, updated per frame)
- Head center X (live)
- Phone detection confidence (live)
- Loss timer countdown (ms remaining until trigger)
- Cooldown timer countdown
- Session stats: triggers today, average focus duration, longest focus streak
- FPS counter for CV pipeline
- Scrollable log of recent events with timestamps:
  ```
  [14:23:01] Gaze lost — looking left (gaze_x: 0.18)
  [14:23:21] Trigger fired (21.2s loss streak)
  [14:23:25] Orb shown
  [14:25:01] Focus restored
  ```

---

## Settings Schema (chrome.storage.sync)

```js
{
  breatheEnabled: true,
  cameraGranted: false,
  devMode: false,
  gazeThresholdMs: 20000,
  cooldownMs: 120000,
  sensitivity: 'medium',   // 'low' | 'medium' | 'high'
  breatheSettings: {
    color: {
      name: 'Ocean',
      grad: 'radial-gradient(...)',
      glow: 'rgba(74,158,255,0.55)',
      rgb:  [74, 158, 255]
    },
    timings: { in: 4, hold: 4, out: 4, hold2: 4 },
    pattern: 'box'
  }
}
```

Sensitivity presets:
```js
sensitivity: {
  low:    { gazeWindow: { x: [0.25, 0.75], y: [0.20, 0.80] }, phoneConf: 0.80, phoneFrames: 5 },
  medium: { gazeWindow: { x: [0.35, 0.65], y: [0.30, 0.70] }, phoneConf: 0.65, phoneFrames: 3 },
  high:   { gazeWindow: { x: [0.42, 0.58], y: [0.38, 0.62] }, phoneConf: 0.50, phoneFrames: 2 },
}
```

---

## Performance Constraints

- FaceMesh: target 15 fps, skip frames if CPU > 80%
- ObjectDetector: run every 200ms regardless of FaceMesh fps
- OpenCV preprocessing: run only if FaceMesh has a face (skip blank frames)
- If `document.hidden` on the active tab: pause the CV pipeline entirely (`offscreen.js` stops requesting animation frames)
- Total CPU budget: < 8% sustained on a modern laptop

---

## Libraries and CDN Sources

All loaded in `offscreen.html` via script tags:

```html
<!-- OpenCV.js -->
<script src="https://docs.opencv.org/4.8.0/opencv.js"></script>

<!-- MediaPipe Face Mesh -->
<script src="https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/face_mesh.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@mediapipe/camera_utils/camera_utils.js"></script>

<!-- MediaPipe Tasks Vision (for ObjectDetector) -->
<script src="https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/vision_bundle.js"></script>
```

No npm, no bundler, no build step. The extension loads directly from source files.

---

## Known Gotchas for Claude Code

1. **Offscreen document lifecycle** — Chrome only allows one offscreen document per extension at a time. Check `chrome.offscreen.hasDocument()` before calling `createDocument()`. The offscreen document persists until explicitly closed or the extension reloads.

2. **CSP in offscreen.html** — The manifest must declare a permissive CSP for the offscreen page to load CDN scripts. Add to manifest:
   ```json
   "content_security_policy": {
     "extension_pages": "script-src 'self' https://docs.opencv.org https://cdn.jsdelivr.net; object-src 'self'"
   }
   ```

3. **MediaPipe WASM files** — `@mediapipe/face_mesh` loads `.wasm` and `.tflite` files relative to the script URL. When loaded from CDN this works. If you switch to local files, you must call `setOptions({ locateFile: ... })`.

4. **`getUserMedia` in offscreen** — Chrome 116+ allows `getUserMedia` in offscreen documents with `"display-media"` or `"user-media"` reason. Use `"user-media"` as the reason when calling `chrome.offscreen.createDocument()`.

5. **Message routing** — The background service worker can't hold references to tabs between events (it may be killed). Use `chrome.tabs.query({ active: true, currentWindow: true })` fresh each time you need to send to the active tab.

6. **OpenCV.js async load** — `opencv.js` fires a global `cv['onRuntimeInitialized']` callback when WASM is ready. Don't start the pipeline until this fires.

7. **FaceMesh iris landmarks** — Iris refinement (landmarks 468–477) only appears when `refineLandmarks: true` is passed to FaceMesh options. Without it, landmarks cap at 467.

8. **Dev mode canvas** — The dev panel receives `DEV_FRAME` messages containing raw landmark arrays (not ImageData). Reconstruct the overlay by drawing the camera frame from `ImageBitmap` and then plotting landmarks. Do not try to send raw ImageData through `sendMessage` — it's not structured-cloneable at large sizes. Send a compressed JPEG data URL at 0.4 quality instead.

---

## What Already Exists

The following files from a previous iteration can be reused with modification:

- `content.css` — all orb, ring, shader overlay, and context menu styles are complete
- `content.js` — shader WebGL code, orb rendering, context menu, breath animation are complete. **Replace** the idle-based focus detection section (lines 65–97) with a message listener for `TRIGGER_BREATHE` from the background worker instead.
- `manifest.json` — needs `offscreen` added to permissions and CSP added
- `popup.html` / `popup.js` — needs camera permission flow added as first-run screen
- `background.js` — needs full rewrite to broker messages and manage offscreen document lifecycle
- `icons/` — complete, no changes needed

The primary new files to write from scratch: `offscreen.html`, `offscreen.js`, `devtools.html`, `devtools.js`.
