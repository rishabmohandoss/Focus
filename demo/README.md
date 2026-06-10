# Breathe — Focus Orb · Standalone Web Demo

The full Breathe pipeline (face mesh gaze tracking, phone detection, breathing orb)
running in a plain web page — no Chrome extension install needed. Everything runs
on-device; no frames or data leave the browser.

## Run locally

Any static file server works. From this folder:

```bash
python3 -m http.server 8470
```

Then open <http://localhost:8470>. (Don't open `index.html` directly from Finder —
`file://` pages can't use the camera or load the WASM models.)

## Put it on the internet (free, ~1 minute)

Drag this whole `demo/` folder onto **https://app.netlify.com/drop** — you get a
public HTTPS URL immediately, no account needed for a temporary site (create a free
account to keep it). Camera access works because Netlify serves over HTTPS.

Equivalents: Vercel, Cloudflare Pages, GitHub Pages — any static host over HTTPS.

## Demo tips

- The trigger threshold defaults to **6 seconds** here (the extension ships with 20 s)
  so audiences aren't left waiting; change it in the HUD.
- The **"Trigger now"** button fires the shader + orb instantly — useful as a backup
  if stage lighting confuses the gaze tracker.
- Hold up a phone to show the second detection path; the HUD draws the detection box.
- Right-click the orb for breathing patterns and colors.

## Differences from the extension

Same detection code and UI, but: settings aren't persisted, there's no cooldown
sync across tabs, and the telemetry HUD is always visible (it replaces the
extension's hidden dev panel). Detection runs only while this tab is visible.
