"use client";

const SFX_STORAGE_KEY = "forkplay_hw_sfx_enabled";

let audioCtx: AudioContext | null = null;
let lastTickMs = 0;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === "suspended") {
    void audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function isSfxEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(SFX_STORAGE_KEY);
    // Opt-in by default (only enabled when explicitly turned on)
    return raw === "1";
  } catch {
    return false;
  }
}

export function setSfxEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SFX_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

/** Crisp 12ms mechanical keycap click (Teenage Engineering tactile switch feel) */
export function playKeyClick(): void {
  if (!isSfxEnabled()) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  try {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "triangle";
    osc.frequency.setValueAtTime(1450, now);
    osc.frequency.exponentialRampToValueAtTime(280, now + 0.016);

    gain.gain.setValueAtTime(0.06, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.018);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.02);
  } catch {
    // Ignore Web Audio errors when autoplay is blocked
  }
}

/** Deeper 2-stage mechanical plastic cartridge seating thock */
export function playCartridgeSnap(): void {
  if (!isSfxEnabled()) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  try {
    const now = ctx.currentTime;

    const body = ctx.createOscillator();
    const bodyGain = ctx.createGain();
    body.type = "sine";
    body.frequency.setValueAtTime(210, now);
    body.frequency.exponentialRampToValueAtTime(72, now + 0.045);
    bodyGain.gain.setValueAtTime(0.11, now);
    bodyGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.05);
    body.connect(bodyGain);
    bodyGain.connect(ctx.destination);
    body.start(now);
    body.stop(now + 0.055);

    const latch = ctx.createOscillator();
    const latchGain = ctx.createGain();
    latch.type = "triangle";
    latch.frequency.setValueAtTime(1850, now + 0.022);
    latch.frequency.exponentialRampToValueAtTime(520, now + 0.036);
    latchGain.gain.setValueAtTime(0.0001, now);
    latchGain.gain.setValueAtTime(0.055, now + 0.022);
    latchGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.04);
    latch.connect(latchGain);
    latchGain.connect(ctx.destination);
    latch.start(now + 0.022);
    latch.stop(now + 0.045);
  } catch {
    // Ignore Web Audio errors
  }
}

/** Subtle rate-limited detent notch tick when dragging Royalty Mixer faders */
export function playFaderTick(): void {
  if (!isSfxEnabled()) return;
  const nowMs = performance.now();
  if (nowMs - lastTickMs < 38) return;
  lastTickMs = nowMs;

  const ctx = getAudioContext();
  if (!ctx) return;

  try {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(920, now);
    osc.frequency.exponentialRampToValueAtTime(420, now + 0.01);

    gain.gain.setValueAtTime(0.03, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.012);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.014);
  } catch {
    // Ignore Web Audio errors
  }
}

/** Mechanical toggle switch flip sound */
export function playSwitchFlip(on: boolean): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  try {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "triangle";
    osc.frequency.setValueAtTime(on ? 880 : 620, now);
    osc.frequency.exponentialRampToValueAtTime(on ? 1320 : 320, now + 0.024);

    gain.gain.setValueAtTime(0.055, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.028);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.03);
  } catch {
    // Ignore Web Audio errors
  }
}
