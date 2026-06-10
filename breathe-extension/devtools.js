// Breathe — devtools.js
// Dev panel: draws the camera feed with CV overlays from DEV_FRAME messages
// and shows live state/metrics/log. Per gotcha #8, the message carries a raw
// JPEG data URL plus landmark arrays — this file reconstructs the overlay
// locally rather than receiving a pre-rendered image.

'use strict';

const STATE_COLORS = {
  FOCUSED:      '#22c55e',
  LOSING_FOCUS: '#f59e0b',
  LOST:         '#ef4444',
  COOLDOWN:     '#6b7280',
};

// Mirrors the iris/corner pairs offscreen.js uses for gaze computation.
const GAZE_VECTOR_PAIRS = [
  [468, 33], [468, 133],   // left iris → outer/inner corner
  [473, 362], [473, 263],  // right iris → outer/inner corner
];

const canvas = document.getElementById('dev-canvas');
const ctx    = canvas.getContext('2d');

const frameImg = new Image();
let latestFrameData = null;
frameImg.onload = () => { if (latestFrameData) drawOverlay(latestFrameData); };

function onDevFrame(data) {
  latestFrameData = data;
  frameImg.src = data.frame;
  updateMetrics(data);
}

function drawArrow(x1, y1, x2, y2, color) {
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const headLen = 6;
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
}

function drawOverlay(data) {
  const w = canvas.width, h = canvas.height;
  ctx.drawImage(frameImg, 0, 0, w, h);

  const landmarks = data.landmarks || [];
  if (landmarks.length) {
    ctx.fillStyle = '#00ff66';
    for (const lm of landmarks) {
      ctx.beginPath();
      ctx.arc(lm.x * w, lm.y * h, 1.2, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 1;
    for (const [a, b] of GAZE_VECTOR_PAIRS) {
      const A = landmarks[a], B = landmarks[b];
      if (!A || !B) continue;
      ctx.beginPath();
      ctx.moveTo(A.x * w, A.y * h);
      ctx.lineTo(B.x * w, B.y * h);
      ctx.stroke();
    }

    const cx = w / 2, cy = h / 2;
    drawArrow(cx, cy, cx + (data.gazeX - 0.5) * w, cy + (data.gazeY - 0.5) * h, '#facc15');
  }

  if (data.phoneBox) {
    const b = data.phoneBox;
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = 2;
    ctx.strokeRect(b.x, b.y, b.width, b.height);
    ctx.fillStyle = '#ef4444';
    ctx.font = '10px monospace';
    ctx.fillText(`phone ${(data.phoneConf * 100).toFixed(0)}%`, b.x, Math.max(10, b.y - 4));
  }

  ctx.lineWidth = 4;
  ctx.strokeStyle = STATE_COLORS[data.state] || '#6b7280';
  ctx.strokeRect(2, 2, w - 4, h - 4);
}

// ── Metrics + stats panel ────────────────────────────────
function fmtSeconds(ms) {
  return ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`;
}

function fmtDuration(ms) {
  if (!ms) return '—';
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function setStateBadge(state) {
  const badge = document.getElementById('state-badge');
  badge.textContent = state;
  const color = STATE_COLORS[state] || '#9ca3af';
  badge.style.color = color;
  badge.style.borderColor = color;
}

function updateMetrics(data) {
  document.getElementById('m-gaze-x').textContent = data.gazeX.toFixed(2);
  document.getElementById('m-gaze-y').textContent = data.gazeY.toFixed(2);
  document.getElementById('m-head-x').textContent = data.headX.toFixed(2);
  document.getElementById('m-phone-conf').textContent = `${(data.phoneConf * 100).toFixed(0)}%`;
  document.getElementById('m-loss-timer').textContent = fmtSeconds(data.lossRemainingMs);
  document.getElementById('m-cooldown-timer').textContent = fmtSeconds(data.cooldownRemainingMs);
  document.getElementById('m-fps').textContent = data.fps;

  document.getElementById('s-triggers').textContent = data.stats.triggersToday;
  document.getElementById('s-avg').textContent = fmtDuration(data.stats.avgFocusMs);
  document.getElementById('s-longest').textContent = fmtDuration(data.stats.longestFocusMs);

  setStateBadge(data.state);
}

// ── Event log ────────────────────────────────────────────
const logEl = document.getElementById('log');
const MAX_LOG_LINES = 200;

function appendLog(message, ts) {
  const time = new Date(ts).toLocaleTimeString('en-GB'); // HH:MM:SS
  const line = document.createElement('div');
  line.className = 'log-line';
  line.textContent = `[${time}] ${message}`;
  logEl.appendChild(line);
  while (logEl.children.length > MAX_LOG_LINES) logEl.removeChild(logEl.firstChild);
  logEl.scrollTop = logEl.scrollHeight;
}

// ── Wiring ───────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message) => {
  switch (message.type) {
    case 'DEV_FRAME':
      onDevFrame(message.data);
      break;
    case 'DEV_LOG':
      appendLog(message.message, message.ts);
      break;
    case 'CV_STATE':
      setStateBadge(message.state);
      break;
  }
});
