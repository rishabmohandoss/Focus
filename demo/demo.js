// Breathe — Focus Orb · standalone web demo
// Runs the extension's full pipeline in a single page: camera → FaceMesh
// gaze tracking + ObjectDetector phone detection → focus-loss state machine
// → shader + breathing orb. No extension APIs; everything stays on-device.

(function () {
  'use strict';

  // ── Detection constants (mirrors offscreen.js) ─────────
  const STATES = { FOCUSED: 'FOCUSED', LOSING_FOCUS: 'LOSING_FOCUS', LOST: 'LOST', COOLDOWN: 'COOLDOWN' };

  const SENSITIVITY_PRESETS = {
    low:    { gazeWindow: { x: [0.25, 0.75], y: [0.20, 0.80] }, phoneConf: 0.80, phoneFrames: 5 },
    medium: { gazeWindow: { x: [0.35, 0.65], y: [0.30, 0.70] }, phoneConf: 0.65, phoneFrames: 3 },
    high:   { gazeWindow: { x: [0.42, 0.58], y: [0.38, 0.62] }, phoneConf: 0.50, phoneFrames: 2 },
  };
  const HEAD_WINDOW = [0.30, 0.70];

  const TARGET_FPS        = 15;
  const FRAME_INTERVAL_MS = 1000 / TARGET_FPS;
  const PHONE_CHECK_MS    = 200;
  const RECOVERY_GRACE_MS = 3000;

  // Demo-friendly defaults: snappy trigger, short cooldown.
  const settings = {
    gazeThresholdMs: 6000,
    cooldownMs:      15000,
    sensitivity:     'medium',
  };

  // Orb appearance/timing (mirrors content.js defaults).
  const orbSettings = {
    color: {
      name: 'Ocean',
      grad: 'radial-gradient(circle at 35% 35%, #8ecfff, #4a9eff 45%, #1a6ee0 75%, #0d4db8)',
      glow: 'rgba(74,158,255,0.55)',
      rgb:  [74, 158, 255]
    },
    timings: { in: 4, hold: 4, out: 4, hold2: 4 },
    pattern: 'box'
  };

  const SHADER_DURATION_MS = 3800;
  const ORB_AUTO_HIDE_MS   = 30000;

  // ── DOM handles ─────────────────────────────────────────
  const btnStart   = document.getElementById('btn-start');
  const startHint  = document.getElementById('start-hint');
  const hud        = document.getElementById('hud');
  const explainer  = document.getElementById('explainer');
  const preview    = document.getElementById('preview');
  const previewCtx = preview.getContext('2d');
  const logEl      = document.getElementById('log');
  const loadError  = document.getElementById('load-error');

  let videoEl, camCanvas, camCtx;

  // ── Pipeline state ───────────────────────────────────────
  let cameraStream = null;
  let faceMesh, objectDetector;
  let faceMeshBusy = false;
  let cvPaused = false;
  let lastPhoneCheckTime = 0;

  let lastGaze  = { gazeX: 0.5, gazeY: 0.5 };
  let lastHeadX = 0.5;
  let lastPhoneBox = null;
  let lastPhoneConfidence = 0;
  let phoneConsecutive = 0;
  let phoneDetectedActive = false;

  const frameTimes = [];
  let currentFps = 0;
  function recordFrame(now) {
    frameTimes.push(now);
    while (frameTimes.length && now - frameTimes[0] > 1000) frameTimes.shift();
    currentFps = frameTimes.length;
  }

  // ── Focus-loss state machine (mirrors offscreen.js) ─────
  let state = STATES.FOCUSED;
  let lossStartTime     = null;
  let lossTriggerReason = null;
  let recoveryStartTime = null;
  let cooldownStartTime = null;

  function setState(next) {
    if (state === next) return;
    state = next;
    updateStateBadge();
  }

  function logEvent(message) {
    const time = new Date().toLocaleTimeString('en-GB');
    const line = document.createElement('div');
    line.className = 'log-line';
    line.textContent = `[${time}] ${message}`;
    logEl.appendChild(line);
    while (logEl.children.length > 60) logEl.removeChild(logEl.firstChild);
    logEl.scrollTop = logEl.scrollHeight;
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
        logEvent(`Trigger fired (${streakSec}s ${lossTriggerReason} loss streak)`);
        triggerBreathSequence();
        recoveryStartTime = null;
        setState(STATES.LOST);
        break;
      }

      case STATES.LOST: {
        const recovering = focused && !phoneTriggered;
        if (recovering) {
          if (recoveryStartTime === null) recoveryStartTime = now;
          if (now - recoveryStartTime >= RECOVERY_GRACE_MS) {
            logEvent('Focus restored');
            hideOrb();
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
          setState(STATES.FOCUSED);
        }
        break;
      }
    }
  }

  // ── Gaze tracking (mirrors offscreen.js) ─────────────────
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
    return { gazeX: (left.x + right.x) / 2, gazeY: (left.y + right.y) / 2 };
  }

  function isLookingAtScreen(gaze, gazeWindow) {
    return gaze.gazeX >= gazeWindow.x[0] && gaze.gazeX <= gazeWindow.x[1]
        && gaze.gazeY >= gazeWindow.y[0] && gaze.gazeY <= gazeWindow.y[1];
  }

  function isFacingScreen(headX) {
    return headX >= HEAD_WINDOW[0] && headX <= HEAD_WINDOW[1];
  }

  // ── Phone detection (mirrors offscreen.js) ───────────────
  function checkPhoneDetection(now) {
    if (!objectDetector) return;
    if (now - lastPhoneCheckTime < PHONE_CHECK_MS) return;
    lastPhoneCheckTime = now;

    const preset = SENSITIVITY_PRESETS[settings.sensitivity];
    let result;
    try {
      result = objectDetector.detectForVideo(videoEl, Math.round(now));
    } catch (err) {
      return;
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

  // ── HUD ──────────────────────────────────────────────────
  const STATE_COLORS = {
    FOCUSED: '#22c55e', LOSING_FOCUS: '#f59e0b', LOST: '#ef4444', COOLDOWN: '#6b7280',
  };

  function updateStateBadge() {
    const badge = document.getElementById('state-badge');
    badge.textContent = state;
    const color = STATE_COLORS[state] || '#9ca3af';
    badge.style.color = color;
    badge.style.borderColor = color;
  }

  function updateMetrics(now, gaze, headX) {
    document.getElementById('m-gaze-x').textContent = gaze.gazeX.toFixed(2);
    document.getElementById('m-gaze-y').textContent = gaze.gazeY.toFixed(2);
    document.getElementById('m-head-x').textContent = headX.toFixed(2);
    document.getElementById('m-phone').textContent = `${(lastPhoneConfidence * 100).toFixed(0)}%`;
    document.getElementById('m-fps').textContent = currentFps;
    document.getElementById('m-countdown').textContent =
      (state === STATES.FOCUSED && lossStartTime !== null)
        ? `${(Math.max(0, settings.gazeThresholdMs - (now - lossStartTime)) / 1000).toFixed(1)}s`
        : (state === STATES.COOLDOWN
          ? `cooldown ${(Math.max(0, settings.cooldownMs - (now - cooldownStartTime)) / 1000).toFixed(0)}s`
          : '—');
  }

  function drawPreview(landmarks, gaze) {
    const w = preview.width, h = preview.height;
    previewCtx.drawImage(videoEl, 0, 0, w, h);

    if (landmarks) {
      previewCtx.fillStyle = '#00ff66';
      for (const lm of landmarks) {
        previewCtx.fillRect(lm.x * w, lm.y * h, 1.4, 1.4);
      }
      const cx = w / 2, cy = h / 2;
      previewCtx.strokeStyle = '#facc15';
      previewCtx.lineWidth = 2;
      previewCtx.beginPath();
      previewCtx.moveTo(cx, cy);
      previewCtx.lineTo(cx + (gaze.gazeX - 0.5) * w, cy + (gaze.gazeY - 0.5) * h);
      previewCtx.stroke();
    }

    if (lastPhoneBox) {
      const b = lastPhoneBox;
      previewCtx.strokeStyle = '#ef4444';
      previewCtx.lineWidth = 2;
      previewCtx.strokeRect(b.x, b.y, b.width, b.height);
      previewCtx.fillStyle = '#ef4444';
      previewCtx.font = '11px monospace';
      previewCtx.fillText(`phone ${(lastPhoneConfidence * 100).toFixed(0)}%`, b.x, Math.max(11, b.y - 4));
    }

    previewCtx.lineWidth = 4;
    previewCtx.strokeStyle = STATE_COLORS[state] || '#6b7280';
    previewCtx.strokeRect(2, 2, w - 4, h - 4);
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
      headX = landmarks[NOSE_TIP].x;
      lastGaze = gaze;
      lastHeadX = headX;

      const preset = SENSITIVITY_PRESETS[settings.sensitivity];
      focused = isLookingAtScreen(gaze, preset.gazeWindow) && isFacingScreen(headX);
    }

    const now = performance.now();
    updateStateMachine(now, focused, phoneDetectedActive, lastPhoneConfidence);
    updateMetrics(now, gaze, headX);
    drawPreview(landmarks, gaze);
  }

  // ── Main processing loop (timer-driven, like the extension) ─
  function processingTick() {
    const now = performance.now();
    if (cvPaused || !cameraStream) return;
    if (videoEl.readyState < 2) return;
    recordFrame(now);

    camCtx.drawImage(videoEl, 0, 0, camCanvas.width, camCanvas.height);
    checkPhoneDetection(now);

    if (!faceMeshBusy && faceMesh) {
      faceMeshBusy = true;
      faceMesh.send({ image: videoEl }).catch(() => { faceMeshBusy = false; });
    }
  }

  // Pause analysis while the demo tab is hidden.
  document.addEventListener('visibilitychange', () => {
    cvPaused = document.hidden;
  });

  // ── Boot ─────────────────────────────────────────────────
  function showLoadError(text) {
    loadError.textContent = text;
    loadError.hidden = false;
    btnStart.disabled = false;
    btnStart.textContent = '▶  Start the demo';
  }

  async function start() {
    btnStart.disabled = true;
    btnStart.textContent = 'Starting camera…';
    loadError.hidden = true;

    videoEl = document.createElement('video');
    videoEl.autoplay = true;
    videoEl.playsInline = true;
    videoEl.muted = true;
    videoEl.style.display = 'none';
    document.body.appendChild(videoEl);

    camCanvas = document.createElement('canvas');
    camCanvas.width = 320;
    camCanvas.height = 240;
    camCtx = camCanvas.getContext('2d', { willReadFrequently: true });

    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { width: 320, height: 240, facingMode: 'user' },
      });
      videoEl.srcObject = cameraStream;
      await videoEl.play();
    } catch (err) {
      showLoadError(
        err.name === 'NotAllowedError'
          ? 'Camera access was denied — the demo needs it to track focus. Allow camera for this site and try again.'
          : `Could not start the camera (${err.name}). Close other apps using it and try again.`
      );
      return;
    }

    btnStart.textContent = 'Loading models…';
    try {
      faceMesh = new FaceMesh({ locateFile: (file) => `lib/face_mesh/${file}` });
      faceMesh.setOptions({
        maxNumFaces: 1,
        refineLandmarks: true,
        minDetectionConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      faceMesh.onResults(onFaceMeshResults);

      // vision_bundle.js is an ES module — it must be import()ed; a classic
      // <script> tag fails to parse it and defines no global.
      const { FilesetResolver, ObjectDetector } =
        (await import('./lib/tasks_vision/vision_bundle.js')).default;
      const fileset = await FilesetResolver.forVisionTasks('lib/tasks_vision/wasm');
      objectDetector = await ObjectDetector.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: 'lib/models/efficientdet_lite0.tflite' },
        scoreThreshold: 0.3,
        runningMode: 'VIDEO',
      });
    } catch (err) {
      console.error('[Breathe demo] model init failed:', err);
      showLoadError(`Failed to load the vision models (${err.message || err}). ` +
        'Make sure you are serving this folder over http(s), not opening index.html directly.');
      return;
    }

    btnStart.parentElement.removeChild(startHint);
    btnStart.remove();
    hud.hidden = false;
    explainer.hidden = false;
    updateStateBadge();
    logEvent('Pipeline running — look away to trigger the orb');

    setInterval(processingTick, FRAME_INTERVAL_MS);
  }

  btnStart.addEventListener('click', start);

  // ── Demo controls ────────────────────────────────────────
  document.getElementById('sel-threshold').addEventListener('change', (e) => {
    settings.gazeThresholdMs = +e.target.value;
    document.getElementById('threshold-echo').textContent = (+e.target.value / 1000);
  });
  document.getElementById('sel-sensitivity').addEventListener('change', (e) => {
    settings.sensitivity = e.target.value;
  });
  document.getElementById('btn-trigger').addEventListener('click', () => {
    logEvent('Manual trigger');
    triggerBreathSequence();
    recoveryStartTime = null;
    setState(STATES.LOST);
  });

  /* ════════════════════════════════════════════════════════
     Orb + shader + context menu (ported from content.js)
     ════════════════════════════════════════════════════════ */

  let shaderVisible   = false;
  let glCtx           = null;
  let shaderProgram   = null;
  let animFrameId     = null;
  let shaderStartTime = null;
  let orbHideTimer    = null;

  const COLORS = [
    { name:'Ocean',    grad:'radial-gradient(circle at 35% 35%, #8ecfff, #4a9eff 45%, #1a6ee0 75%, #0d4db8)', glow:'rgba(74,158,255,0.55)',   rgb:[74,158,255]  },
    { name:'Amethyst', grad:'radial-gradient(circle at 35% 35%, #c4b5fd, #8b5cf6 45%, #5b21b6 75%, #3b0d99)', glow:'rgba(139,92,246,0.55)',  rgb:[139,92,246]  },
    { name:'Forest',   grad:'radial-gradient(circle at 35% 35%, #6ee7b7, #10b981 45%, #047857 75%, #022c22)', glow:'rgba(16,185,129,0.5)',   rgb:[16,185,129]  },
    { name:'Rose',     grad:'radial-gradient(circle at 35% 35%, #fda4af, #f43f5e 45%, #be123c 75%, #7f0022)', glow:'rgba(244,63,94,0.5)',    rgb:[244,63,94]   },
    { name:'Ember',    grad:'radial-gradient(circle at 35% 35%, #fde68a, #f59e0b 45%, #b45309 75%, #6b2d00)', glow:'rgba(245,158,11,0.5)',   rgb:[245,158,11]  },
    { name:'Iris',     grad:'radial-gradient(circle at 35% 35%, #e0e7ff, #818cf8 45%, #4338ca 75%, #1e1b4b)', glow:'rgba(129,140,248,0.5)',  rgb:[129,140,248] },
    { name:'Sky',      grad:'radial-gradient(circle at 35% 35%, #bae6fd, #0ea5e9 45%, #0369a1 75%, #012d57)', glow:'rgba(14,165,233,0.5)',   rgb:[14,165,233]  },
    { name:'Mint',     grad:'radial-gradient(circle at 35% 35%, #d1fae5, #34d399 45%, #059669 75%, #022c22)', glow:'rgba(52,211,153,0.5)',   rgb:[52,211,153]  },
  ];

  const PATTERNS = {
    box:       { label:'Box',        ratio:'4·4·4·4', tag:'balance & focus',  in:4, hold:4, out:4, hold2:4 },
    calm46:    { label:'4-6 calm',   ratio:'4·—·6·—', tag:'stress relief',    in:4, hold:0, out:6, hold2:0 },
    p478:      { label:'4-7-8',      ratio:'4·7·8·—', tag:'anxiety & sleep',  in:4, hold:7, out:8, hold2:0 },
    coherence: { label:'Coherence',  ratio:'6·—·6·—', tag:'HRV & clarity',    in:6, hold:0, out:6, hold2:0 },
  };

  function triggerBreathSequence() {
    shaderVisible = true;
    showShaderOverlay();
    setTimeout(() => {
      hideShaderOverlay();
      showOrb();
    }, SHADER_DURATION_MS);
  }

  // ── WebGL shader overlay ─────────────────────────────────
  let shaderOverlayEl = null;

  function buildShaderOverlay() {
    if (shaderOverlayEl) return;

    shaderOverlayEl = document.createElement('div');
    shaderOverlayEl.id = 'breathe-shader-overlay';

    const canvas = document.createElement('canvas');
    shaderOverlayEl.appendChild(canvas);

    const skip = document.createElement('div');
    skip.className = 'breathe-skip';
    skip.textContent = 'skip · return to focus';
    skip.addEventListener('click', () => {
      hideShaderOverlay();
      showOrb();
    });
    shaderOverlayEl.appendChild(skip);

    document.body.appendChild(shaderOverlayEl);
    initWebGL(canvas);
  }

  function showShaderOverlay() {
    buildShaderOverlay();
    resizeCanvas();
    shaderOverlayEl.classList.add('visible');
    shaderStartTime = performance.now();
    if (!animFrameId) renderLoop();
  }

  function hideShaderOverlay() {
    if (!shaderOverlayEl) return;
    shaderOverlayEl.classList.remove('visible');
    shaderVisible = false;
    if (animFrameId) { cancelAnimationFrame(animFrameId); animFrameId = null; }
  }

  function resizeCanvas() {
    if (!shaderOverlayEl) return;
    const canvas = shaderOverlayEl.querySelector('canvas');
    canvas.width  = window.innerWidth  * devicePixelRatio;
    canvas.height = window.innerHeight * devicePixelRatio;
    if (glCtx) glCtx.viewport(0, 0, canvas.width, canvas.height);
  }

  window.addEventListener('resize', resizeCanvas);

  const VERT_SRC = `
    attribute vec2 a_pos;
    void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }
  `;

  const FRAG_SRC = `
    precision highp float;
    uniform float u_time;
    uniform vec2  u_res;
    uniform vec3  u_color;
    uniform float u_alpha;

    #define PI 3.14159265358979

    float ring(vec2 uv, float r, float width, float softness) {
      float d = length(uv) - r;
      return smoothstep(width + softness, width - softness, abs(d));
    }

    float noise(vec2 p) {
      return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
    }

    float smoothNoise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      float a = noise(i);
      float b = noise(i + vec2(1.0, 0.0));
      float c = noise(i + vec2(0.0, 1.0));
      float d = noise(i + vec2(1.0, 1.0));
      return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
    }

    void main() {
      vec2 uv = (gl_FragCoord.xy - u_res * 0.5) / min(u_res.x, u_res.y);
      float t = u_time * 0.55;

      float angle = atan(uv.y, uv.x);
      float dist  = length(uv);
      float wave  = 0.012 * sin(angle * 6.0 + t * 1.8)
                  + 0.008 * sin(angle * 11.0 - t * 2.5);
      float r = dist + wave;

      float n = smoothNoise(uv * 3.5 + t * 0.3) * 0.5
              + smoothNoise(uv * 7.0 - t * 0.5) * 0.25;

      float rings = 0.0;
      for (int i = 0; i < 9; i++) {
        float fi    = float(i);
        float speed = 0.18 + fi * 0.04;
        float radius = mod(fi * 0.11 + t * speed, 0.85) + 0.04;
        float w     = 0.008 + fi * 0.001 + n * 0.004;
        float alpha = 1.0 - (radius / 0.85);
        rings += ring(vec2(r, 0.0), radius, w, 0.004) * alpha;
      }

      float glow = exp(-dist * 6.5) * 1.2;

      vec3 baseCol = u_color / 255.0;
      vec3 darkCol = baseCol * 0.18;
      float blend  = smoothstep(0.7, 0.0, dist);
      vec3 col     = mix(darkCol, baseCol, blend);

      float ringBright = clamp(rings + glow * 0.6, 0.0, 1.0);
      col = mix(col, baseCol * 1.4, ringBright * 0.85);

      float vig = smoothstep(0.9, 0.35, dist);
      col *= vig;

      gl_FragColor = vec4(col, u_alpha * vig * 0.92);
    }
  `;

  function initWebGL(canvas) {
    const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false });
    if (!gl) return;
    glCtx = gl;

    const vert = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const frag = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vert || !frag) return;

    shaderProgram = gl.createProgram();
    gl.attachShader(shaderProgram, vert);
    gl.attachShader(shaderProgram, frag);
    gl.linkProgram(shaderProgram);
    gl.useProgram(shaderProgram);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1,-1,  1,-1,  -1,1,
       1,-1,  1, 1,  -1,1,
    ]), gl.STATIC_DRAW);

    const posLoc = gl.getAttribLocation(shaderProgram, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  function compileShader(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.warn('[Breathe demo] Shader compile error:', gl.getShaderInfoLog(s));
      return null;
    }
    return s;
  }

  function renderLoop() {
    if (!shaderVisible && !shaderOverlayEl?.classList.contains('visible')) return;

    const now     = performance.now();
    const elapsed = (now - shaderStartTime) / 1000;

    const dur = SHADER_DURATION_MS / 1000;
    let alpha = 1.0;
    if (elapsed < 0.6) alpha = elapsed / 0.6;
    else if (elapsed > dur - 0.6) alpha = Math.max(0, (dur - elapsed) / 0.6);

    if (glCtx && shaderProgram) {
      const gl     = glCtx;
      const canvas = shaderOverlayEl.querySelector('canvas');
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const rgb = orbSettings.color.rgb || [74, 158, 255];

      gl.uniform1f(gl.getUniformLocation(shaderProgram, 'u_time'), elapsed);
      gl.uniform2f(gl.getUniformLocation(shaderProgram, 'u_res'), canvas.width, canvas.height);
      gl.uniform3f(gl.getUniformLocation(shaderProgram, 'u_color'), rgb[0], rgb[1], rgb[2]);
      gl.uniform1f(gl.getUniformLocation(shaderProgram, 'u_alpha'), alpha);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    animFrameId = requestAnimationFrame(renderLoop);
  }

  // ── Orb ──────────────────────────────────────────────────
  let orbWrapEl = null;
  let orbEl     = null;
  let phaseEl   = null;
  let breathAnimTimer = null;

  const PHASES = ['inhale', 'hold', 'exhale', 'hold'];
  const PHASE_KEYS = ['in', 'hold', 'out', 'hold2'];

  function buildOrb() {
    if (orbWrapEl) return;

    orbWrapEl = document.createElement('div');
    orbWrapEl.id = 'breathe-orb-wrap';

    const ring2 = document.createElement('div');
    ring2.className = 'breathe-ring breathe-ring-2';
    const ring1 = document.createElement('div');
    ring1.className = 'breathe-ring breathe-ring-1';

    orbEl = document.createElement('div');
    orbEl.id = 'breathe-orb';

    const sheen = document.createElement('div');
    sheen.className = 'breathe-sheen';
    orbEl.appendChild(sheen);

    phaseEl = document.createElement('div');
    phaseEl.className = 'breathe-phase-label';
    phaseEl.textContent = 'breathe';

    orbWrapEl.appendChild(ring2);
    orbWrapEl.appendChild(ring1);
    orbWrapEl.appendChild(orbEl);
    orbWrapEl.appendChild(phaseEl);

    orbEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openContextMenu(e.clientX, e.clientY);
    });

    document.body.appendChild(orbWrapEl);
    applyOrbColor();
  }

  function applyOrbColor() {
    if (!orbEl) return;
    const c = orbSettings.color;
    orbEl.style.background  = c.grad;
    orbEl.style.boxShadow   = `0 0 22px ${c.glow}, 0 0 60px ${c.glow.replace(/[\d.]+\)$/, '0.15)')}`;

    document.querySelectorAll('.breathe-ring').forEach(r => {
      r.style.borderColor = c.glow.replace(/[\d.]+\)$/, '0.22)');
    });

    updateOrbAnimation();
  }

  function updateOrbAnimation() {
    if (!orbEl) return;
    const t = orbSettings.timings;
    const total = (t.in + t.hold + t.out + t.hold2) || 10;
    orbEl.style.animation = `breathe-orb-pulse ${total}s ease-in-out infinite`;

    const styleId = 'breathe-orb-kf';
    let styleEl = document.getElementById(styleId);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = styleId;
      document.head.appendChild(styleEl);
    }
    const pct = {
      inhaleEnd:  Math.round((t.in / total) * 100),
      hold1End:   Math.round(((t.in + t.hold) / total) * 100),
      exhaleEnd:  Math.round(((t.in + t.hold + t.out) / total) * 100),
    };
    styleEl.textContent = `
      @keyframes breathe-orb-pulse {
        0%                  { transform: scale(0.85); }
        ${pct.inhaleEnd}%   { transform: scale(1.08); }
        ${pct.hold1End}%    { transform: scale(1.08); }
        ${pct.exhaleEnd}%   { transform: scale(0.85); }
        100%                { transform: scale(0.85); }
      }
    `;
    runPhaseLabels();
  }

  function runPhaseLabels() {
    clearTimeout(breathAnimTimer);
    let phase = 0;
    function tick() {
      if (!phaseEl) return;
      const key = PHASE_KEYS[phase];
      const dur = orbSettings.timings[key];
      if (dur === 0) { phase = (phase + 1) % 4; tick(); return; }
      phaseEl.textContent = PHASES[phase];
      phase = (phase + 1) % 4;
      breathAnimTimer = setTimeout(tick, dur * 1000);
    }
    tick();
  }

  function showOrb() {
    buildOrb();
    orbWrapEl.classList.add('visible');
    clearTimeout(orbHideTimer);
    orbHideTimer = setTimeout(hideOrb, ORB_AUTO_HIDE_MS);
  }

  function hideOrb() {
    if (!orbWrapEl) return;
    orbWrapEl.classList.remove('visible');
    clearTimeout(breathAnimTimer);
  }

  // ── Context menu (right-click the orb) ───────────────────
  let ctxEl = null;

  function buildContextMenu() {
    if (ctxEl) return;

    ctxEl = document.createElement('div');
    ctxEl.id = 'breathe-ctx-menu';

    ctxEl.innerHTML = `
      <div class="bctx-header">Breathe · customise</div>

      <div class="bctx-section">
        <div class="bctx-label">Breath pattern</div>
        <div class="bctx-pattern-grid" id="bctx-pattern-grid">
          ${Object.entries(PATTERNS).map(([key, p]) => `
            <div class="bctx-pattern-btn${key === orbSettings.pattern ? ' active' : ''}" data-key="${key}">
              <span class="bctx-pattern-name">${p.label}</span>
              <span class="bctx-pattern-ratio">${p.ratio}</span>
              <span class="bctx-pattern-tag">${p.tag}</span>
            </div>
          `).join('')}
        </div>
      </div>

      <div class="bctx-section" style="border-bottom:none;">
        <div class="bctx-label">Orb colour</div>
        <div class="bctx-color-row" id="bctx-color-row">
          ${COLORS.map((c, i) => `
            <div class="bctx-swatch${orbSettings.color.name === c.name ? ' selected' : ''}"
                 data-idx="${i}" style="background:${c.grad}" title="${c.name}"></div>
          `).join('')}
        </div>
      </div>

      <div class="bctx-footer">
        <button class="bctx-btn-save" id="bctx-close">done</button>
      </div>
    `;

    document.body.appendChild(ctxEl);

    ctxEl.querySelector('#bctx-pattern-grid').addEventListener('click', e => {
      const btn = e.target.closest('.bctx-pattern-btn');
      if (!btn) return;
      const p = PATTERNS[btn.dataset.key];
      orbSettings.pattern = btn.dataset.key;
      orbSettings.timings = { in: p.in, hold: p.hold, out: p.out, hold2: p.hold2 };
      ctxEl.querySelectorAll('.bctx-pattern-btn').forEach(b =>
        b.classList.toggle('active', b.dataset.key === btn.dataset.key));
      applyOrbColor();
    });

    ctxEl.querySelector('#bctx-color-row').addEventListener('click', e => {
      const sw = e.target.closest('.bctx-swatch');
      if (!sw) return;
      ctxEl.querySelectorAll('.bctx-swatch').forEach(s => s.classList.remove('selected'));
      sw.classList.add('selected');
      orbSettings.color = { ...COLORS[parseInt(sw.dataset.idx)] };
      applyOrbColor();
    });

    ctxEl.querySelector('#bctx-close').addEventListener('click', closeContextMenu);
  }

  function openContextMenu(x, y) {
    buildContextMenu();
    ctxEl.classList.add('open');

    const menuW = 304, menuH = 420;
    const vw = window.innerWidth, vh = window.innerHeight;
    let left = x + 8;
    let top  = y - menuH - 8;
    if (left + menuW > vw) left = vw - menuW - 12;
    if (top < 8) top = y + 8;
    ctxEl.style.left = left + 'px';
    ctxEl.style.top  = top  + 'px';

    setTimeout(() => document.addEventListener('click', onOutsideClick, { once: true }), 50);
  }

  function closeContextMenu() {
    if (ctxEl) ctxEl.classList.remove('open');
  }

  function onOutsideClick(e) {
    if (ctxEl && !ctxEl.contains(e.target)) closeContextMenu();
  }

})();
