/* ─────────────────────────────────────────────
   Breathe Focus Orb — content.js
   ───────────────────────────────────────────── */

(function () {
  'use strict';

  // ── Constants ──────────────────────────────
  const SHADER_DURATION_MS  = 3_800;    // how long the shader plays before dissolving to orb
  const ORB_AUTO_HIDE_MS    = 30_000;   // orb auto-hides after this long on screen

  // ── State ──────────────────────────────────
  let shaderVisible   = false;
  let glCtx           = null;
  let shaderProgram   = null;
  let animFrameId     = null;
  let shaderStartTime = null;
  let orbHideTimer    = null;

  // Settings (persisted via chrome.storage.sync)
  let settings = {
    color: {
      grad: 'radial-gradient(circle at 35% 35%, #8ecfff, #4a9eff 45%, #1a6ee0 75%, #0d4db8)',
      glow: 'rgba(74,158,255,0.55)',
      rgb:  [74, 158, 255]
    },
    timings: { in: 4, hold: 4, out: 4, hold2: 4 },
    pattern: 'box'
  };

  // ── Load stored settings ────────────────────
  if (typeof chrome !== 'undefined' && chrome.storage) {
    chrome.storage.sync.get(['breatheSettings'], (res) => {
      if (res.breatheSettings) settings = { ...settings, ...res.breatheSettings };
      applyOrbColor();
    });
  }

  // ── Colour palette ─────────────────────────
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

  // ── Breath patterns ────────────────────────
  const PATTERNS = {
    box:       { label:'Box',        ratio:'4·4·4·4', tag:'balance & focus',  in:4, hold:4, out:4, hold2:4 },
    calm46:    { label:'4-6 calm',   ratio:'4·—·6·—', tag:'stress relief',    in:4, hold:0, out:6, hold2:0 },
    p478:      { label:'4-7-8',      ratio:'4·7·8·—', tag:'anxiety & sleep',  in:4, hold:7, out:8, hold2:0 },
    coherence: { label:'Coherence',  ratio:'6·—·6·—', tag:'HRV & clarity',    in:6, hold:0, out:6, hold2:0 },
  };

  // ── Focus detection ─────────────────────────
  // Focus loss is now detected by the camera CV pipeline in offscreen.js.
  // This script just reacts to the background worker's routed messages.
  chrome.runtime.onMessage.addListener((message) => {
    switch (message.type) {
      case 'TRIGGER_BREATHE':
        triggerBreathSequence();
        break;
      case 'HIDE_ORB':
        hideOrb();
        break;
    }
  });

  // ── Trigger sequence ────────────────────────
  function triggerBreathSequence() {
    shaderVisible = true;
    showShaderOverlay();
    setTimeout(() => {
      hideShaderOverlay();
      showOrb();
    }, SHADER_DURATION_MS);
  }

  // ── WebGL Shader Overlay ────────────────────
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

  // ── GLSL Shaders ────────────────────────────
  const VERT_SRC = `
    attribute vec2 a_pos;
    void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }
  `;

  // Ripple concentric rings shader — inspired by aliimam's shader-animation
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

      /* wavy polar distortion */
      float angle = atan(uv.y, uv.x);
      float dist  = length(uv);
      float wave  = 0.012 * sin(angle * 6.0 + t * 1.8)
                  + 0.008 * sin(angle * 11.0 - t * 2.5);
      float r = dist + wave;

      /* layered noise for organic feel */
      float n = smoothNoise(uv * 3.5 + t * 0.3) * 0.5
              + smoothNoise(uv * 7.0 - t * 0.5) * 0.25;

      /* concentric rings — radiating outward from centre */
      float rings = 0.0;
      int NUM = 9;
      for (int i = 0; i < 9; i++) {
        float fi    = float(i);
        float speed = 0.18 + fi * 0.04;
        float radius = mod(fi * 0.11 + t * speed, 0.85) + 0.04;
        float w     = 0.008 + fi * 0.001 + n * 0.004;
        float alpha = 1.0 - (radius / 0.85);
        rings += ring(vec2(r, 0.0), radius, w, 0.004) * alpha;
      }

      /* glow at origin */
      float glow = exp(-dist * 6.5) * 1.2;

      /* colour — base from orb tint, cooled to dark at edges */
      vec3 baseCol = u_color / 255.0;
      vec3 darkCol = baseCol * 0.18;
      float blend  = smoothstep(0.7, 0.0, dist);
      vec3 col     = mix(darkCol, baseCol, blend);

      /* mix rings over bg */
      float ringBright = clamp(rings + glow * 0.6, 0.0, 1.0);
      col = mix(col, baseCol * 1.4, ringBright * 0.85);

      /* vignette */
      float vig = smoothstep(0.9, 0.35, dist);
      col *= vig;

      /* fade in/out driven by u_alpha */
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
      console.warn('[Breathe] Shader compile error:', gl.getShaderInfoLog(s));
      return null;
    }
    return s;
  }

  function renderLoop() {
    if (!shaderVisible && !shaderOverlayEl?.classList.contains('visible')) return;

    const now     = performance.now();
    const elapsed = (now - shaderStartTime) / 1000;

    // fade in first 0.6s, fade out last 0.6s of SHADER_DURATION_MS
    const dur = SHADER_DURATION_MS / 1000;
    let alpha = 1.0;
    if (elapsed < 0.6) alpha = elapsed / 0.6;
    else if (elapsed > dur - 0.6) alpha = Math.max(0, (dur - elapsed) / 0.6);

    if (glCtx && shaderProgram) {
      const gl     = glCtx;
      const canvas = shaderOverlayEl.querySelector('canvas');
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const rgb = settings.color.rgb || [74, 158, 255];

      gl.uniform1f(gl.getUniformLocation(shaderProgram, 'u_time'), elapsed);
      gl.uniform2f(gl.getUniformLocation(shaderProgram, 'u_res'), canvas.width, canvas.height);
      gl.uniform3f(gl.getUniformLocation(shaderProgram, 'u_color'), rgb[0], rgb[1], rgb[2]);
      gl.uniform1f(gl.getUniformLocation(shaderProgram, 'u_alpha'), alpha);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    animFrameId = requestAnimationFrame(renderLoop);
  }

  // ── Orb ────────────────────────────────────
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

    // Right-click context menu
    orbEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openContextMenu(e.clientX, e.clientY);
    });

    document.body.appendChild(orbWrapEl);
    applyOrbColor();
  }

  function applyOrbColor() {
    if (!orbEl) return;
    const c = settings.color;
    orbEl.style.background  = c.grad;
    orbEl.style.boxShadow   = `0 0 22px ${c.glow}, 0 0 60px ${c.glow.replace(/[\d.]+\)$/, '0.15)')}`;

    const rings = document.querySelectorAll('.breathe-ring');
    rings.forEach(r => {
      r.style.borderColor = c.glow.replace(/[\d.]+\)$/, '0.22)');
    });

    updateOrbAnimation();
  }

  function updateOrbAnimation() {
    if (!orbEl) return;
    const t = settings.timings;
    const total = (t.in + t.hold + t.out + t.hold2) || 10;
    orbEl.style.animation = `breathe-orb-pulse ${total}s ease-in-out infinite`;

    // Inject keyframe dynamically to match timing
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
    clearInterval(breathAnimTimer);
    let phase = 0;
    function tick() {
      if (!phaseEl) return;
      const key = PHASE_KEYS[phase];
      const dur = settings.timings[key];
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
    startOrbHideTimer();
  }

  function hideOrb() {
    if (!orbWrapEl) return;
    orbWrapEl.classList.remove('visible');
    clearInterval(breathAnimTimer);
  }

  function startOrbHideTimer() {
    clearTimeout(orbHideTimer);
    orbHideTimer = setTimeout(hideOrb, ORB_AUTO_HIDE_MS);
  }

  // ── Context Menu ────────────────────────────
  let ctxEl = null;

  function buildContextMenu() {
    if (ctxEl) return;

    ctxEl = document.createElement('div');
    ctxEl.id = 'breathe-ctx-menu';

    ctxEl.innerHTML = `
      <div class="bctx-header">Breathe · customise</div>

      <div class="bctx-section">
        <div class="bctx-label">Focus mode</div>
        <div class="bctx-focus-row">
          <div class="bctx-focus-chip active" data-mode="deep">Deep work</div>
          <div class="bctx-focus-chip" data-mode="creative">Creative</div>
          <div class="bctx-focus-chip" data-mode="calm">Calm down</div>
          <div class="bctx-focus-chip" data-mode="energy">Energise</div>
        </div>
      </div>

      <div class="bctx-section">
        <div class="bctx-label">Breath pattern</div>
        <div class="bctx-pattern-grid" id="bctx-pattern-grid">
          ${Object.entries(PATTERNS).map(([key, p]) => `
            <div class="bctx-pattern-btn${key === settings.pattern ? ' active' : ''}" data-key="${key}">
              <span class="bctx-pattern-name">${p.label}</span>
              <span class="bctx-pattern-ratio">${p.ratio}</span>
              <span class="bctx-pattern-tag">${p.tag}</span>
            </div>
          `).join('')}
        </div>
      </div>

      <div class="bctx-section">
        <div class="bctx-label">Custom timing (seconds)</div>
        <div class="bctx-timing-row">
          ${['in','hold','out','hold2'].map((k, i) => `
            <div class="bctx-timing-field">
              <span class="bctx-timing-key">${['IN','HOLD','OUT','HOLD'][i]}</span>
              <span class="bctx-timing-val" id="bctx-val-${k}">${settings.timings[k]}</span>
              <div class="bctx-stepper">
                <button class="bctx-step-btn" data-key="${k}" data-delta="1">▲</button>
                <button class="bctx-step-btn" data-key="${k}" data-delta="-1">▼</button>
              </div>
            </div>
          `).join('')}
        </div>
      </div>

      <div class="bctx-section" style="border-bottom:none;">
        <div class="bctx-label">Orb colour</div>
        <div class="bctx-color-row" id="bctx-color-row">
          ${COLORS.map((c, i) => `
            <div class="bctx-swatch${settings.color.name === c.name ? ' selected' : ''}"
                 data-idx="${i}" style="background:${c.grad}" title="${c.name}"></div>
          `).join('')}
        </div>
      </div>

      <div class="bctx-footer">
        <button class="bctx-btn-cancel" id="bctx-cancel">cancel</button>
        <button class="bctx-btn-save" id="bctx-save">save changes</button>
      </div>
    `;

    document.body.appendChild(ctxEl);
    bindContextMenuEvents();
  }

  function bindContextMenuEvents() {
    // Focus mode chips
    ctxEl.querySelectorAll('.bctx-focus-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        ctxEl.querySelectorAll('.bctx-focus-chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        const modeMap = {
          deep:     'box',
          creative: 'calm46',
          calm:     'p478',
          energy:   'coherence',
        };
        const pKey = modeMap[chip.dataset.mode];
        if (pKey) selectPattern(pKey);
      });
    });

    // Pattern buttons
    ctxEl.querySelector('#bctx-pattern-grid').addEventListener('click', e => {
      const btn = e.target.closest('.bctx-pattern-btn');
      if (!btn) return;
      selectPattern(btn.dataset.key);
    });

    // Timing steppers
    ctxEl.addEventListener('click', e => {
      const btn = e.target.closest('.bctx-step-btn');
      if (!btn) return;
      const key   = btn.dataset.key;
      const delta = parseInt(btn.dataset.delta);
      settings.timings[key] = Math.max(0, Math.min(12, settings.timings[key] + delta));
      ctxEl.querySelector(`#bctx-val-${key}`).textContent = settings.timings[key];
      // Deselect pattern since it's now custom
      ctxEl.querySelectorAll('.bctx-pattern-btn').forEach(b => b.classList.remove('active'));
      settings.pattern = 'custom';
    });

    // Colour swatches
    ctxEl.querySelector('#bctx-color-row').addEventListener('click', e => {
      const sw = e.target.closest('.bctx-swatch');
      if (!sw) return;
      ctxEl.querySelectorAll('.bctx-swatch').forEach(s => s.classList.remove('selected'));
      sw.classList.add('selected');
      settings.color = { ...COLORS[parseInt(sw.dataset.idx)] };
      applyOrbColor();
    });

    // Cancel / Save
    ctxEl.querySelector('#bctx-cancel').addEventListener('click', closeContextMenu);
    ctxEl.querySelector('#bctx-save').addEventListener('click', () => {
      saveSettings();
      closeContextMenu();
    });
  }

  function selectPattern(key) {
    const p = PATTERNS[key];
    if (!p) return;
    settings.pattern  = key;
    settings.timings  = { in: p.in, hold: p.hold, out: p.out, hold2: p.hold2 };
    ctxEl.querySelectorAll('.bctx-pattern-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.key === key);
    });
    ['in','hold','out','hold2'].forEach(k => {
      const el = ctxEl.querySelector(`#bctx-val-${k}`);
      if (el) el.textContent = settings.timings[k];
    });
    applyOrbColor();
  }

  function openContextMenu(x, y) {
    buildContextMenu();
    ctxEl.classList.add('open');

    // Position so it doesn't clip out of viewport
    const menuW = 304, menuH = 480;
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

  function saveSettings() {
    if (typeof chrome !== 'undefined' && chrome.storage) {
      chrome.storage.sync.set({ breatheSettings: settings });
    }
    updateOrbAnimation();
  }

})();
