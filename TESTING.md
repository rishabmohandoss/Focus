# Breathe — Focus Orb · Tester Guide

Thanks for testing! Breathe is a Chrome extension that watches (on-device, nothing leaves your machine) for when you look away from the screen or pick up your phone, then gently brings you back with a guided breathing orb.

## Install (2 minutes)

1. Unzip this file anywhere (keep the `breathe-extension/` folder intact).
2. Open Chrome and go to `chrome://extensions/`.
3. Turn on **Developer mode** (toggle, top-right).
4. Click **Load unpacked** and select the `breathe-extension/` folder.
5. Click the Breathe icon in the toolbar and follow the camera permission prompt.
   **Important:** if Chrome offers "Allow this time" vs "Allow on every visit", pick **"Allow on every visit"** — a one-time grant expires when the permission tab closes and the extension stops working. The page now waits until the detection pipeline confirms the camera is live before reporting success.

Requires Chrome 109+ (or Edge/Brave/Opera equivalents). Firefox and Safari are not supported.

## Try it

- Open any normal webpage, then look away from the screen (or hold up your phone) for ~20 seconds → a ripple animation plays, then a breathing orb appears. Follow it, look back at the screen, and it fades out.
- **Right-click the orb** to change breathing pattern, timing, and color.
- Click the toolbar icon for settings: gaze threshold, cooldown, sensitivity, and a live camera thumbnail.
- Toggle **Dev mode** in the popup to open a diagnostics panel with the camera feed, face landmarks, gaze vectors, and an event log.

## What to test / report

- Camera permission flow: first run, denying it, revoking it later (chrome → Settings → Privacy → Camera).
- Detection quality in your lighting, with/without glasses, at your usual sitting distance.
- Toggling the extension off — your webcam light should turn OFF within a second.
- Restart Chrome — the extension should still trigger afterwards.
- CPU usage while it runs (check Chrome's Task Manager, ⇧Esc) and any console errors at `chrome://extensions` → Breathe → "Inspect views".
- Whether the orb renders sanely on the sites you use daily.

## Privacy

All face/phone detection runs locally in WASM inside the extension. No video frames, telemetry, or analytics are sent anywhere — feel free to verify in the Network tab.

Report issues to Rishabh (rm2289@njit.edu) with: Chrome version, OS, what you did, what you expected, what happened, and any console output.
