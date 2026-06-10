# Claude Code Prompt — Breathe CV Extension

## Context

You are building a Chrome extension called **Breathe**. A full project spec is in `SPEC.md` — read it completely before writing any code.

The extension uses the device camera to detect when a user loses focus (via eye gaze tracking and phone detection), then triggers a full-screen WebGL shader animation followed by a breathing orb that guides them back to focus through breathwork.

Some files from a prior iteration already exist and are listed in the "What Already Exists" section of the spec. Do not rewrite those from scratch — read them first and modify only what the spec says to change.

---

## Your Task

Build the complete extension in this order. Do not skip steps or batch them.

### Step 1 — Read everything first
Read `SPEC.md` in full. Then read every existing file listed under "What Already Exists." Only then begin writing code.

### Step 2 — Update manifest.json
Add `offscreen` to permissions. Add the CSP block for the offscreen page CDN sources. Do not change anything else.

### Step 3 — Rewrite background.js
The background service worker has three jobs:
- On `CAMERA_GRANTED` message: create the offscreen document (check `hasDocument()` first)
- Route `FOCUS_LOST` / `PHONE_DETECTED` from offscreen → find active tab → send `TRIGGER_BREATHE`
- Route `FOCUS_RESTORED` from offscreen → send `HIDE_ORB` to active tab
- Handle `GET_STATUS` and `SET_SETTINGS` from popup

### Step 4 — Build offscreen.html
Minimal HTML shell. Load OpenCV.js, MediaPipe FaceMesh, and MediaPipe Tasks Vision from CDN (exact URLs in spec). Hidden `<video>` and `<canvas>` elements. No visible UI.

### Step 5 — Build offscreen.js
This is the core of the project. Follow the Detection Pipeline section of the spec precisely.

Structure it in this order:
1. Wait for OpenCV.js WASM ready callback before starting anything
2. Request camera via `getUserMedia`
3. Initialize FaceMesh with `refineLandmarks: true`
4. Initialize ObjectDetector with efficientdet_lite0
5. Start the processing loop at 15fps using `requestAnimationFrame`
6. Implement the gaze tracking algorithm exactly as described in the spec
7. Implement the focus loss state machine (FOCUSED → LOSING_FOCUS → LOST → COOLDOWN)
8. Send `DEV_FRAME` messages every frame when dev mode is on
9. Read settings from `chrome.storage.sync` on init and listen for `SET_SETTINGS` messages to update live

### Step 6 — Modify content.js
Remove lines 65–97 (the idle-based focus detection). Replace with:
- A `chrome.runtime.onMessage` listener for `TRIGGER_BREATHE` → call `triggerBreathSequence()`
- A listener for `HIDE_ORB` → call `hideOrb()`
Keep everything else (shader, orb, context menu) exactly as-is.

### Step 7 — Rebuild popup.html + popup.js
Two views:
- **First-run view** (when `cameraGranted` is false in storage): explanation card + "Allow camera access" button
- **Main view** (after permission): all settings as described in the spec's Popup section

### Step 8 — Build devtools.html + devtools.js
Two-panel layout as described in the spec's Dev Mode section. Receives `DEV_FRAME` messages via `chrome.runtime.onMessage`. Draws overlays using the landmark data onto a canvas.

### Step 9 — Verify
After all files are written:
- Check every `chrome.runtime.sendMessage` call has a corresponding listener somewhere
- Check the offscreen document is created with reason `"user-media"` and the correct `justification` string
- Check `refineLandmarks: true` is set on FaceMesh
- Check the CSP in manifest allows all CDN domains used in offscreen.html
- Check there are no `import` / `export` statements (no bundler, plain scripts only)

---

## Hard Rules

- No bundler, no npm, no build step. Every file runs directly in Chrome as plain JS.
- No `import` or `export` statements anywhere. Use globals.
- All MediaPipe and OpenCV loaded via `<script src="...">` CDN tags in offscreen.html only.
- Never send raw `ImageData` through `chrome.runtime.sendMessage`. Send a JPEG data URL at quality 0.4 for dev frames.
- Never call `getUserMedia` from content.js or background.js. Only from offscreen.js.
- Never use `localStorage`. Use `chrome.storage.sync` for all persistence.
- The CV pipeline must pause when `document.hidden` would be true on the active tab. Listen for `chrome.tabs.onActivated` and `chrome.tabs.onUpdated` in background.js to track this and send `PAUSE_CV` / `RESUME_CV` to offscreen.js.
- Keep the gaze window values configurable via the sensitivity setting — do not hardcode them.

---

## Definition of Done

The extension loads unpacked in Chrome without errors. On a page with the extension active:

1. Clicking the extension icon shows the popup.
2. If camera not granted: the permission flow appears and works.
3. After granting camera: the main settings view loads with live camera thumbnail.
4. Enabling dev mode opens the dev panel window showing landmarks and state.
5. Covering the camera or looking away for the configured threshold triggers the shader animation, then the orb.
6. Holding a phone near the face triggers the same sequence.
7. Right-clicking the orb opens the context menu with all controls working.
8. Saving settings in the context menu persists across page reloads.
9. The extension uses less than 10% CPU on a modern laptop during normal operation.
