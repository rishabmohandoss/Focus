'use strict';

const btnAllow      = document.getElementById('btn-allow');
const btnRetry      = document.getElementById('btn-retry');
const statusError   = document.getElementById('status-error');
const statusSuccess = document.getElementById('status-success');

const ERROR_HINTS = {
  NotAllowedError:
    'Camera access was denied. If Chrome showed "Allow this time", pick "Allow on every visit" instead — ' +
    'one-time access expires when this tab closes, before Breathe can use it. ' +
    'You can also enable it under chrome://settings/content/camera.',
  NotFoundError:
    'No camera was found. Connect a camera and try again.',
  NotReadableError:
    'The camera is in use by another app. Close anything using the camera (Zoom, Meet, Photo Booth…) and try again.',
};

function showError(name) {
  statusError.textContent = ERROR_HINTS[name]
    || 'Camera access failed' + (name ? ` (${name})` : '') +
       '. Check that your system and browser camera permissions allow Chrome, then try again.';
  statusError.hidden = false;
  statusSuccess.hidden = true;
  btnAllow.hidden = true;
  btnRetry.hidden = false;
}

// The prompt grant alone isn't success: the actual pipeline runs in the
// offscreen document, which can still fail (one-time grants, device busy).
// Wait for its CAMERA_READY / CAMERA_ERROR before declaring victory.
function waitForPipeline(timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.runtime.onMessage.removeListener(onMessage);
      resolve({ ok: false, error: 'Timeout' });
    }, timeoutMs);
    function onMessage(message) {
      if (message.type !== 'CAMERA_READY' && message.type !== 'CAMERA_ERROR') return;
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(onMessage);
      resolve({ ok: message.type === 'CAMERA_READY', error: message.error });
    }
    chrome.runtime.onMessage.addListener(onMessage);
  });
}

async function requestCamera() {
  statusError.hidden = true;
  btnAllow.disabled = true;
  btnAllow.textContent = 'Requesting…';

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    stream.getTracks().forEach((t) => t.stop());
  } catch (err) {
    console.error('[Breathe] getUserMedia failed:', err.name, err.message);
    btnAllow.disabled = false;
    btnAllow.textContent = 'Allow camera access';
    showError(err.name);
    return;
  }

  btnAllow.textContent = 'Starting focus detection…';
  await chrome.storage.local.set({ cameraGranted: true });
  const pipelineReady = waitForPipeline(10000);
  chrome.runtime.sendMessage({ type: 'CAMERA_GRANTED' });
  const result = await pipelineReady;

  if (result.ok) {
    statusSuccess.hidden = false;
    btnAllow.hidden = true;
    btnRetry.hidden = true;
    setTimeout(() => window.close(), 1500);
  } else {
    btnAllow.disabled = false;
    btnAllow.textContent = 'Allow camera access';
    showError(result.error);
  }
}

btnAllow.addEventListener('click', requestCamera);
btnRetry.addEventListener('click', requestCamera);
