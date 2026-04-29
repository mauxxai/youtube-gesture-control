// YouTube Gesture Control — Content Script
// Audio processing only; camera lives in the detached overlay window

let audioProc = null;
let isEnabled = false;

// ─── Audio Processor ──────────────────────────────────────────────────────────

class AudioProcessor {
  constructor(video) {
    this.video       = video;
    this.useWebAudio = false;

    try {
      this.ctx    = new AudioContext();
      this.source = this.ctx.createMediaElementSource(video);
      this.gain   = this.ctx.createGain();
      this.bass   = this.ctx.createBiquadFilter();
      this.treble = this.ctx.createBiquadFilter();

      this.bass.type            = 'lowshelf';
      this.bass.frequency.value  = 200;
      this.bass.gain.value       = 0;

      this.treble.type            = 'highshelf';
      this.treble.frequency.value  = 4000;
      this.treble.gain.value       = 0;

      this.source
        .connect(this.gain)
        .connect(this.bass)
        .connect(this.treble)
        .connect(this.ctx.destination);

      this.gain.gain.value = video.volume;
      this.useWebAudio     = true;
    } catch (err) {
      console.warn('[GestureCtrl] Web Audio unavailable:', err.message);
    }

    const resume = () => this.ctx?.state === 'suspended' && this.ctx.resume();
    document.addEventListener('click',   resume, { once: true });
    document.addEventListener('keydown', resume, { once: true });
  }

  resume() { this.ctx?.state === 'suspended' && this.ctx.resume(); }

  setVolume(v) {
    const val = clamp(v, 0, 1);
    if (this.useWebAudio)
      this.gain.gain.setTargetAtTime(val, this.ctx.currentTime, 0.05);
    this.video.volume = val;
  }

  setBass(db) {
    if (!this.useWebAudio) return;
    this.bass.gain.setTargetAtTime(clamp(db, -18, 18), this.ctx.currentTime, 0.08);
  }

  setTreble(db) {
    if (!this.useWebAudio) return;
    this.treble.gain.setTargetAtTime(clamp(db, -18, 18), this.ctx.currentTime, 0.08);
  }

  setPitchAndSpeed(pitchSt, speedRate) {
    const pd = Math.abs(pitchSt);
    const sd = Math.abs(speedRate - 1);
    if (pd > 0.4 && pd >= sd * 1.5) {
      this.video.preservesPitch = false;
      this.video.playbackRate   = clamp(Math.pow(2, pitchSt / 12), 0.5, 2.5);
    } else {
      this.video.preservesPitch = true;
      this.video.playbackRate   = clamp(speedRate, 0.25, 2.5);
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

function getVideo() { return document.querySelector('video'); }

function ensureAudio() {
  const vid = getVideo();
  if (!vid) return;
  if (audioProc && audioProc.video !== vid) audioProc = null; // video changed (SPA nav)
  if (!audioProc) audioProc = new AudioProcessor(vid);
}

// ─── Message Handler ──────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) return;

  if (msg.action === 'enable')  { enable();  return; }
  if (msg.action === 'disable') { disable(); return; }

  if (msg.source !== 'gesture') return;

  // Status query — always answer even when disabled
  if (msg.type === 'GET_STATUS') {
    const vid = getVideo();
    sendResponse({
      paused:  vid?.paused  ?? true,
      volume:  vid?.volume  ?? 1,
      rate:    vid?.playbackRate ?? 1,
    });
    return true; // keep channel open for async response
  }

  if (!isEnabled) return;

  ensureAudio();
  if (!audioProc) return;
  audioProc.resume();

  if (msg.type === 'CONTROLS') {
    const v = msg.values;
    audioProc.setVolume(v.index);
    audioProc.setBass((v.ring   - 0.5) * 30);
    audioProc.setTreble((v.pinky - 0.5) * 30);
    audioProc.setPitchAndSpeed((v.middle - 0.5) * 12, 0.5 + v.thumb * 2);
  }

  if (msg.type === 'SEEK') {
    const vid = getVideo();
    if (vid) vid.currentTime = clamp(vid.currentTime + (msg.delta || 0), 0, vid.duration || 0);
  }

  if (msg.type === 'PLAY_PAUSE') {
    const vid = getVideo();
    if (vid) vid.paused ? vid.play() : vid.pause();
  }
});

// ─── Enable / Disable ─────────────────────────────────────────────────────────

function enable()  { isEnabled = true;  chrome.storage.local.set({ enabled: true  }); }
function disable() { isEnabled = false; chrome.storage.local.set({ enabled: false }); }

chrome.storage.local.get(['enabled'], r => { if (r.enabled) enable(); });
