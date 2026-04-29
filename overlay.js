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

  // Primary hand → gesture classification → one fader controlled by hand height
  drawSkeleton(lms[0], '#00ffc8');

  const activeParam = classifyGesture(lms[0]);
  const hv          = getHandHeight(lms[0]);

  if (activeParam) {
    controls[activeParam] = smooth[activeParam].update(hv);
    activeControl = activeParam;
  }

  updateFaders();

  const now = Date.now();
  if (now - lastSendMs >= 34) {
    lastSendMs = now;
    sendToYouTube('CONTROLS', { values: { ...controls } });
  }

  // One-handed fist on single hand = play/pause
  if (lms.length > 1) {
    drawSkeleton(lms[1], '#ff6b35');
    checkFist(lms[1]);
  } else {
    checkFist(lms[0]); // fist on primary hand also works
  }
}

// ─── Gesture classifier ───────────────────────────────────────────────────────
// Makes ONE gesture at a time → selects a parameter.
// Then raise/lower your whole hand to set the value.
//
//  ✋  3-4 fingers up    →  VOL   (index)
//  ✌️  index + middle    →  PITCH (middle)
//  ☝️  index only        →  BASS  (ring)
//  🤙  pinky only        →  TREBLE (pinky)
//  👍  thumb up          →  SPEED  (thumb)
//  (anything else)       →  hold current values
function classifyGesture(lm) {
  // Finger is "up" when tip is meaningfully above its PIP joint
  const up = (tipI, pipI) => lm[tipI].y < lm[pipI].y - 0.03;

  const idx = up(8,  6);
  const mid = up(12, 10);
  const rng = up(16, 14);
  const pky = up(20, 18);
  const thm = lm[4].y < lm[2].y - 0.05; // thumb tip well above its MCP

  const n = [idx, mid, rng, pky].filter(Boolean).length;

  if (n >= 3)                           return 'index';  // ✋ open palm  → VOL
  if (idx && mid && !rng && !pky)       return 'middle'; // ✌️ peace      → PITCH
  if (idx && !mid && !rng && !pky)      return 'ring';   // ☝️ point      → BASS
  if (pky && !idx && !mid)              return 'pinky';  // 🤙 pinky      → TREBLE
  if (thm && !idx && !mid && !rng)      return 'thumb';  // 👍 thumbs up  → SPEED
  return null; // hold current values
}

// Hand height: wrist near top of frame = 1.0, near bottom = 0.0
// Active range: wrist between y=0.75 (hand low) and y=0.10 (hand high)
function getHandHeight(lm) {
  return clamp((0.75 - lm[0].y) / 0.65, 0, 1);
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
