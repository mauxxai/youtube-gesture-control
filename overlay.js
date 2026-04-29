// Gesture Control Overlay — MediaPipe Tasks Vision + DJ mixer UI
// Runs as a standalone extension window; sends data to YouTube tab via background

// MediaPipe Tasks Vision (modern API — replaces broken @mediapipe/hands 0.4.x)
import { HandLandmarker, FilesetResolver } from './lib/vision_bundle.mjs';

// Tab to control (passed as URL param)
const tabId = parseInt(new URLSearchParams(location.search).get('tabId') || '0');

// ─── Hand skeleton topology ───────────────────────────────────────────────────
const CONNECTIONS = [
  [0,1],[1,2],[2,3],[3,4],
  [5,6],[6,7],[7,8],
  [9,10],[10,11],[11,12],
  [13,14],[14,15],[15,16],
  [17,18],[18,19],[19,20],
  [0,5],[5,9],[9,13],[13,17],[0,17],
];
const TIPS       = [4, 8, 12, 16, 20];
const TIP_COLORS = ['#fbbf24','#00ffc8','#ff6b35','#a855f7','#3b82f6'];

// ─── EMA smoother ─────────────────────────────────────────────────────────────
class EMA {
  constructor(a = 0.22) { this.a = a; this.v = null; }
  update(x) { this.v = this.v === null ? x : this.a * x + (1 - this.a) * this.v; return this.v; }
}
const smooth = {
  thumb: new EMA(0.35), index: new EMA(0.35), middle: new EMA(0.35),
  ring:  new EMA(0.35), pinky: new EMA(0.35),
};

// ─── State ────────────────────────────────────────────────────────────────────
let controls     = { index: 1, middle: 0.5, ring: 0.5, pinky: 0.5, thumb: 0.5 };
let activeControl = null;
let handDetected  = false;
let lastSendMs    = 0;
let lastFistTime  = 0;

// ─── DOM refs ─────────────────────────────────────────────────────────────────
const video    = document.getElementById('input-video');
const canvas   = document.getElementById('output-canvas');
const ctx      = canvas.getContext('2d');
const vizCvs   = document.getElementById('viz-canvas');
const vizCtx   = vizCvs.getContext('2d');
const elLoad   = document.getElementById('loading');
const elLoadMsg= document.getElementById('load-msg');
const elNoHand = document.getElementById('no-hand-msg');
const elDot    = document.getElementById('hand-dot');
const elHandTxt= document.getElementById('hand-txt');
const elVidSt  = document.getElementById('vid-status');

const fEl = {
  vol:   document.getElementById('f-vol'),
  pitch: document.getElementById('f-pitch'),
  bass:  document.getElementById('f-bass'),
  treb:  document.getElementById('f-treb'),
  spd:   document.getElementById('f-spd'),
};
const vEl = {
  vol:   document.getElementById('v-vol'),
  pitch: document.getElementById('v-pitch'),
  bass:  document.getElementById('v-bass'),
  treb:  document.getElementById('v-treb'),
  spd:   document.getElementById('v-spd'),
};

// ─── Camera + Hand Detection ──────────────────────────────────────────────────
async function startCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user' },
      audio: false,
    });
    video.srcObject = stream;
    video.play().catch(() => {});

    // Wait until the video stream has real pixel dimensions (max 5 s)
    await new Promise(resolve => {
      const poll = () => video.videoWidth > 0 ? resolve() : setTimeout(poll, 80);
      poll();
      setTimeout(resolve, 5000);
    });

    elLoad.classList.add('gone');
    await initHandDetection();

  } catch (err) {
    elLoadMsg.textContent = err.name === 'NotAllowedError' ? 'CAMERA DENIED' : 'CAMERA ERROR';
    console.error('[GestureCtrl] Camera:', err);
  }
}

// ─── MediaPipe Tasks Vision (replaces broken @mediapipe/hands 0.4) ────────────
async function initHandDetection() {
  try {
    elHandTxt.textContent = 'LOADING MODEL…';

    const vision = await FilesetResolver.forVisionTasks(
      chrome.runtime.getURL('lib/wasm')
    );

    const landmarker = await HandLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: chrome.runtime.getURL('lib/hand_landmarker.task'),
        delegate: 'GPU',
      },
      runningMode:                 'VIDEO',
      numHands:                    2,
      minHandDetectionConfidence:  0.5,
      minHandPresenceConfidence:   0.5,
      minTrackingConfidence:       0.5,
    });

    elHandTxt.textContent = 'SHOW HAND';

    canvas.width  = video.videoWidth  || 640;
    canvas.height = video.videoHeight || 480;

    function processFrame() {
      // Keep canvas in sync with actual camera resolution
      if (video.videoWidth > 0 && video.videoWidth !== canvas.width) {
        canvas.width  = video.videoWidth;
        canvas.height = video.videoHeight;
      }
      try {
        // detectForVideo is synchronous — no Promises, no queuing issues
        const results = landmarker.detectForVideo(video, performance.now());
        // Adapt Tasks Vision result shape to our onResults handler
        onResults({ multiHandLandmarks: results.landmarks || [] });
      } catch (e) {
        console.warn('[GestureCtrl] detect:', e.message);
      }
      requestAnimationFrame(processFrame);
    }
    requestAnimationFrame(processFrame);

  } catch (err) {
    console.error('[GestureCtrl] initHandDetection:', err);
    elHandTxt.textContent = 'MODEL FAILED';
  }
}

// ─── Results ──────────────────────────────────────────────────────────────────
function onResults(results) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const lms = results.multiHandLandmarks;
  if (!lms || lms.length === 0) {
    if (handDetected) {
      handDetected = false;
      elDot.classList.remove('on');
      elHandTxt.textContent = 'NO HAND';
      elHandTxt.classList.remove('active');
      elNoHand.style.display = 'flex';
    }
    return;
  }

  handDetected = true;
  elDot.classList.add('on');
  elHandTxt.textContent = lms.length > 1 ? '2 HANDS LIVE' : '1 HAND LIVE';
  elHandTxt.classList.add('active');
  elNoHand.style.display = 'none';

  // Primary hand → pinch distance per finger controls each parameter
  drawSkeleton(lms[0], '#00ffc8');

  const vals = extractPinchValues(lms[0]);
  Object.assign(controls, vals);
  activeControl = null; // all faders active simultaneously — no single selection

  updateFaders();

  const now = Date.now();
  if (now - lastSendMs >= 34) {
    lastSendMs = now;
    sendToYouTube('CONTROLS', { values: { ...controls } });
  }

  // Second hand fist = play/pause
  if (lms.length > 1) {
    drawSkeleton(lms[1], '#ff6b35');
    checkFist(lms[1]);
  }
}

// ─── Pinch distance controls ─────────────────────────────────────────────────
// Measures the 2-D distance between the THUMB TIP (lm[4]) and each finger tip.
// Close / pinched → 0   |   Spread apart → 1
//
// Normalised by the hand's own size (wrist→middle-MCP distance) so the values
// stay the same regardless of how far the hand is from the camera.
//
//  Thumb ↔ Index   (8)  →  VOL   (index)
//  Thumb ↔ Middle (12)  →  PITCH (middle)
//  Thumb ↔ Ring   (16)  →  BASS  (ring)
//  Thumb ↔ Pinky  (20)  →  TREBLE (pinky)
//  Hand tilt angle       →  SPEED  (thumb)
function extractPinchValues(lm) {
  const thumb = lm[4];

  // Reference: wrist (0) to middle-MCP (9) — scales with camera distance
  const handSize = dist2D(lm[0], lm[9]) || 0.01;
  const maxSpread = handSize * 1.7; // thumb-to-fingertip at max open ≈ 1.7× handSize

  // Hand tilt for speed:
  // vector from wrist(0) to index-MCP(5); angle maps 0(flat) → 0.5(vertical) → 1.0(inverted)
  const dx    = lm[5].x - lm[0].x;
  const dy    = lm[5].y - lm[0].y;
  const angle = Math.atan2(-dy, dx); // positive = up; range −π to +π
  const tilt  = clamp((angle + Math.PI / 2) / Math.PI, 0, 1);

  return {
    index:  smooth.index .update(clamp(dist2D(thumb, lm[8])  / maxSpread, 0, 1)),
    middle: smooth.middle.update(clamp(dist2D(thumb, lm[12]) / maxSpread, 0, 1)),
    ring:   smooth.ring  .update(clamp(dist2D(thumb, lm[16]) / maxSpread, 0, 1)),
    pinky:  smooth.pinky .update(clamp(dist2D(thumb, lm[20]) / maxSpread, 0, 1)),
    thumb:  smooth.thumb .update(tilt),
  };
}

// 2-D Euclidean distance between two MediaPipe landmarks
function dist2D(a, b) {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);
}

// ─── Fist detection ───────────────────────────────────────────────────────────
function checkFist(lm) {
  const allDown = [8,12,16,20].every(i => lm[i].y > lm[0].y - 0.04);
  if (allDown) {
    const now = Date.now();
    if (now - lastFistTime > 800) {
      lastFistTime = now;
      sendToYouTube('PLAY_PAUSE', {});
    }
  }
}

// ─── Draw skeleton ────────────────────────────────────────────────────────────
function drawSkeleton(lm, base) {
  const W = canvas.width, H = canvas.height;
  ctx.shadowBlur  = 6;
  ctx.shadowColor = base;
  ctx.strokeStyle = base + 'aa';
  ctx.lineWidth   = 1.5;

  for (const [a, b] of CONNECTIONS) {
    ctx.beginPath();
    ctx.moveTo(lm[a].x * W, lm[a].y * H);
    ctx.lineTo(lm[b].x * W, lm[b].y * H);
    ctx.stroke();
  }

  TIPS.forEach((ti, i) => {
    const p = lm[ti];
    ctx.shadowColor = TIP_COLORS[i];
    ctx.shadowBlur  = 14;
    ctx.fillStyle   = TIP_COLORS[i];
    ctx.beginPath();
    ctx.arc(p.x * W, p.y * H, 5, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.shadowColor = base; ctx.shadowBlur = 5;
  ctx.fillStyle = base + '99';
  ctx.beginPath();
  ctx.arc(lm[0].x * W, lm[0].y * H, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.shadowBlur = 0;
}

// ─── Fader UI ─────────────────────────────────────────────────────────────────
const PARAM_TO_FADER = { index: 'vol', middle: 'pitch', ring: 'bass', pinky: 'treb', thumb: 'spd' };

function updateFaders() {
  fEl.vol.style.height  = (controls.index  * 100) + '%';
  vEl.vol.textContent   = Math.round(controls.index * 100) + '%';

  fEl.pitch.style.height = (controls.middle * 100) + '%';
  const st = (controls.middle - 0.5) * 12;
  vEl.pitch.textContent  = (st >= 0 ? '+' : '') + st.toFixed(1);

  fEl.bass.style.height = (controls.ring * 100) + '%';
  const bd = (controls.ring - 0.5) * 30;
  vEl.bass.textContent  = (bd >= 0 ? '+' : '') + bd.toFixed(0) + 'dB';

  fEl.treb.style.height = (controls.pinky * 100) + '%';
  const td = (controls.pinky - 0.5) * 30;
  vEl.treb.textContent  = (td >= 0 ? '+' : '') + td.toFixed(0) + 'dB';

  fEl.spd.style.height = (controls.thumb * 100) + '%';
  vEl.spd.textContent  = (0.5 + controls.thumb * 2).toFixed(2) + '×';

  // Highlight the fader currently controlled by hand gesture
  const activeFader = PARAM_TO_FADER[activeControl] || null;
  document.querySelectorAll('.fader-col').forEach(col => {
    const name = col.querySelector('.fader-label')?.textContent?.toLowerCase();
    const isActive = name && activeFader &&
      (name === activeFader || col.dataset.p === activeControl);
    col.classList.toggle('fader-active', !!activeControl &&
      col.dataset.p === activeControl);
  });
}

// ─── Visualizer ───────────────────────────────────────────────────────────────
function animateViz() {
  const W = vizCvs.width, H = vizCvs.height;
  const t = Date.now() * 0.001, N = 52, bw = W / N - 0.4;
  vizCtx.clearRect(0, 0, W, H);
  for (let i = 0; i < N; i++) {
    const f = i / N;
    let amp;
    if      (f < 0.25) amp = controls.ring  * (0.35 + 0.3  * Math.abs(Math.sin(t * 3.1 + i * 1.6)));
    else if (f < 0.55) amp = controls.index * (0.25 + 0.28 * Math.abs(Math.sin(t * 4.7 + i * 1.0)));
    else if (f < 0.80) amp = controls.index * (0.18 + 0.20 * Math.abs(Math.sin(t * 6.1 + i * 0.7)));
    else               amp = controls.pinky * (0.12 + 0.16 * Math.abs(Math.sin(t * 8.3 + i * 0.4)));
    amp *= 0.7 + controls.index * 0.5;
    const bh = Math.max(1, amp * H * 0.92);
    const x  = i * (bw + 0.4);
    const hue = 160 + f * 110;
    vizCtx.fillStyle = `hsla(${hue},100%,62%,${0.55 + amp * 0.45})`;
    vizCtx.fillRect(x, H - bh, bw, bh);
    vizCtx.fillStyle = `hsla(${hue},100%,85%,0.9)`;
    vizCtx.fillRect(x, H - bh - 1, bw, 1);
  }
  requestAnimationFrame(animateViz);
}

// ─── Send to YouTube tab ──────────────────────────────────────────────────────
function sendToYouTube(type, extra) {
  chrome.runtime.sendMessage({ dest: 'content', tabId, type, ...extra });
}

// ─── Manual fader drag ────────────────────────────────────────────────────────
function initManualFaders() {
  document.querySelectorAll('.fader-col').forEach(col => {
    const track = col.querySelector('.fader-track');
    const param = col.dataset.p;
    let active = false;
    const set = e => {
      if (!active) return;
      const rect = track.getBoundingClientRect();
      const cy = e.touches ? e.touches[0].clientY : e.clientY;
      controls[param] = clamp(1 - (cy - rect.top) / rect.height, 0, 1);
      updateFaders();
      sendToYouTube('CONTROLS', { values: { ...controls } });
    };
    track.addEventListener('mousedown',  e => { active = true; set(e); });
    track.addEventListener('touchstart', e => { active = true; set(e); }, { passive: true });
    document.addEventListener('mousemove',  set);
    document.addEventListener('touchmove',  set, { passive: true });
    document.addEventListener('mouseup',  () => active = false);
    document.addEventListener('touchend', () => active = false);
  });
}

// ─── Video status ─────────────────────────────────────────────────────────────
async function syncVideoStatus() {
  if (!tabId) return;
  try {
    const s = await chrome.tabs.sendMessage(tabId, { source: 'gesture', type: 'GET_STATUS' });
    if (s) {
      elVidSt.textContent = s.paused ? '⏸ PAUSED' : '▶ PLAYING';
      elVidSt.classList.toggle('active', !s.paused);
    }
  } catch (_) {}
}

// ─── Buttons ──────────────────────────────────────────────────────────────────
document.getElementById('btn-guide').addEventListener('click', () => {
  document.getElementById('guide').classList.toggle('show');
});
document.getElementById('guide-close').addEventListener('click', () => {
  document.getElementById('guide').classList.remove('show');
});
document.getElementById('btn-cam').addEventListener('click', () => {
  const wrap = document.getElementById('cam-wrap');
  wrap.style.display = wrap.style.display === 'none' ? 'block' : 'none';
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

// ─── Boot ─────────────────────────────────────────────────────────────────────
startCamera();
animateViz();
initManualFaders();
setInterval(syncVideoStatus, 2500);
